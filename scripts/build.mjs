import { execFileSync } from "child_process";
import * as fs from "fs";
import * as path from "path";
import { fileURLToPath } from "url";
import { build as esbuild } from "esbuild";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, "..");
const cliRoot = path.join(repoRoot, "packages", "cli");
const srcRoot = path.join(cliRoot, "src");
const distRoot = path.join(cliRoot, "dist");
const browserRoot = path.join(cliRoot, "browser");
const tempRoot = path.join(cliRoot, `.dist-build-${process.pid}-${Date.now()}`);

// Windows CI intermittently throws EBUSY/EPERM/ENOTEMPTY on rm/cp of the dist
// tree when an antivirus scanner or a lingering file handle briefly locks a
// freshly written file. These operations are idempotent, so a short retry with
// backoff absorbs the transient lock instead of failing the whole build.
const TRANSIENT_FS_CODES = new Set(["EBUSY", "EPERM", "ENOTEMPTY", "EACCES", "EEXIST"]);

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function withFsRetry(fn, attempts = 5) {
  for (let attempt = 1; ; attempt++) {
    try {
      return fn();
    } catch (err) {
      if (attempt >= attempts || !TRANSIENT_FS_CODES.has(err?.code)) throw err;
      sleepSync(attempt * 100);
    }
  }
}

function rmDir(target) {
  withFsRetry(() => fs.rmSync(target, { recursive: true, force: true }));
}

function cpAny(source, target) {
  withFsRetry(() => fs.cpSync(source, target, { recursive: true, force: true }));
}

function tscExec() {
  return process.platform === "win32" ? "tsc.cmd" : "tsc";
}

/** A bundled Swift source, or the JS literal `undefined` before it lands. */
function swiftSource(name) {
  const file = path.join(srcRoot, "bridge/native", `${name}.swift`);
  return fs.existsSync(file) ? JSON.stringify(fs.readFileSync(file, "utf8")) : "undefined";
}

function copySupplementalAssets(targetDir) {
  const shimDir = path.join(targetDir, "bridge/browser-shim");
  fs.mkdirSync(shimDir, { recursive: true });
  fs.copyFileSync(path.join(srcRoot, "bridge/browser-shim/phren-playwright.cjs"), path.join(shimDir, "phren-playwright.cjs"));
  // The CLI's own `mac-windows` command builds the Swift helpers too, and it
  // reads them from the compiled tree rather than the Hook bundle.
  const nativeSource = path.join(srcRoot, "bridge/native");
  if (fs.existsSync(nativeSource)) {
    const nativeTarget = path.join(targetDir, "bridge/native");
    fs.mkdirSync(nativeTarget, { recursive: true });
    for (const entry of fs.readdirSync(nativeSource)) {
      if (entry.endsWith(".swift")) fs.copyFileSync(path.join(nativeSource, entry), path.join(nativeTarget, entry));
    }
  }
  for (const entry of fs.readdirSync(srcRoot)) {
    if (!/^synonyms.*\.json$/u.test(entry)) continue;
    fs.copyFileSync(path.join(srcRoot, entry), path.join(targetDir, entry));
  }
}

async function bundleBrowserAssets(targetDir) {
  const targetGeneratedDir = path.join(targetDir, "generated");
  fs.mkdirSync(targetGeneratedDir, { recursive: true });
  await esbuild({
    bundle: true,
    entryPoints: [path.join(browserRoot, "memory-ui-graph-app.ts")],
    format: "iife",
    legalComments: "none",
    minify: true,
    outfile: path.join(targetGeneratedDir, "memory-ui-graph.browser.js"),
    platform: "browser",
    target: ["es2020"],
  });
  fs.copyFileSync(
    path.join(targetGeneratedDir, "memory-ui-graph.browser.js"),
    path.join(targetDir, "memory-ui-graph.runtime.js"),
  );
}

/**
 * The compiled program as a few code-split chunks, for the commands src/launch.ts names. Each module still sees its
 * own path in import.meta.url: assets, package.json and the wasm file are found relative to it.
 */
async function bundleShortLived(targetDir) {
  // What these files import on demand is one entry per command. Only the commands src/launch.ts names run from here;
  // the rest keep pointing at the plain modules, so the package does not carry their code twice.
  const dispatchers = new Set(["main.js", "cli-registry.js", "cli-handlers.js"]);
  const served = new Set([
    "cli-registry.js", "cli-handlers.js", "status.js", "shared/index.js", "cli/search.js", "cli/actions.js", "cli/govern.js",
    "cli/hooks.js", "cli/session-start.js", "cli/session-stop.js", "cli/session-tool-hook.js",
  ]);
  const inPackage = (file) => path.relative(targetDir, file).split(path.sep).join("/");
  await esbuild({
    entryPoints: [path.join(targetDir, "main.js")],
    outdir: path.join(targetDir, "short-lived"), bundle: true, splitting: true, chunkNames: "[name]-[hash]",
    platform: "node", target: "node22", format: "esm",
    banner: { js: 'import { createRequire as __phrenCreateRequire } from "node:module"; const require = __phrenCreateRequire(import.meta.url);' },
    external: ["bufferutil", "utf-8-validate", "@phren/*", "@modelcontextprotocol/*", "sql.js-fts5", "chalk", "inquirer",
      "playwright-core", "playwright", "@playwright/test"],
    plugins: [{
      name: "module-own-url",
      setup(build) {
        build.onResolve({ filter: /^\.\.?\// }, (args) => {
          if (args.kind !== "dynamic-import" || !dispatchers.has(inPackage(args.importer))) return undefined;
          const target = inPackage(path.resolve(args.resolveDir, args.path));
          return served.has(target) ? undefined : { path: `../${target}`, external: true };
        });
        build.onLoad({ filter: /\.js$/ }, (args) => {
          const relative = inPackage(args.path);
          if (relative.startsWith("..") || path.isAbsolute(relative)) return undefined;
          const contents = fs.readFileSync(args.path, "utf8")
            .replaceAll("import.meta.url", `new URL(${JSON.stringify(`../${relative}`)}, import.meta.url).href`);
          return { contents, loader: "js", resolveDir: path.dirname(args.path) };
        });
      },
    }],
  });
}

function syncTree(sourceDir, targetDir) {
  fs.mkdirSync(targetDir, { recursive: true });
  cpAny(sourceDir, targetDir);
  pruneMissing(sourceDir, targetDir);
}

function pruneMissing(sourceDir, targetDir) {
  if (!fs.existsSync(targetDir)) return;
  for (const entry of fs.readdirSync(targetDir, { withFileTypes: true })) {
    const sourcePath = path.join(sourceDir, entry.name);
    const targetPath = path.join(targetDir, entry.name);
    if (!fs.existsSync(sourcePath)) {
      rmDir(targetPath);
      continue;
    }

    const sourceStat = fs.statSync(sourcePath);
    const targetStat = fs.statSync(targetPath);
    if (sourceStat.isDirectory() && targetStat.isDirectory()) {
      pruneMissing(sourcePath, targetPath);
      continue;
    }
    if (sourceStat.isDirectory() !== targetStat.isDirectory()) {
      rmDir(targetPath);
      cpAny(sourcePath, targetPath);
    }
  }
}

try {
  await import("./build-code.mjs");
  rmDir(tempRoot);
  fs.mkdirSync(tempRoot, { recursive: true });
  await bundleBrowserAssets(tempRoot);
  execFileSync(tscExec(), ["-p", path.join(cliRoot, "tsconfig.json"), "--outDir", tempRoot], {
    cwd: repoRoot,
    stdio: "inherit",
    shell: process.platform === "win32",
  });
  copySupplementalAssets(tempRoot);
  // One self-contained artifact survives npx cache cleanup and does not depend
  // on another application's helper or an npm install at service startup.
  await esbuild({
    entryPoints: [path.join(srcRoot, "bridge/hook-main.ts")],
    outfile: path.join(tempRoot, "bridge-hook.mjs"), bundle: true,
    platform: "node", target: "node22", format: "esm",
    banner: { js: 'import { createRequire as __phrenCreateRequire } from "node:module"; const require = __phrenCreateRequire(import.meta.url);' },
    external: ["bufferutil", "utf-8-validate", "@phren/code", "playwright-core", "playwright", "@playwright/test"],
    define: {
      PHREN_HOOK_VERSION: JSON.stringify(JSON.parse(fs.readFileSync(path.join(cliRoot, "package.json"), "utf8")).version),
      // The simulator helpers' Swift sources ride inside the bundle
      // and are compiled on the Mac that needs them.
      BROWSER_SHIM_SOURCE: JSON.stringify(fs.readFileSync(path.join(srcRoot, "bridge/browser-shim/phren-playwright.cjs"), "utf8")),
      SIMTAP_SOURCE: JSON.stringify(fs.readFileSync(path.join(srcRoot, "bridge/native/simtap.swift"), "utf8")),
      SIMCAST_SOURCE: JSON.stringify(fs.readFileSync(path.join(srcRoot, "bridge/native/simcast.swift"), "utf8")),
      // The Mac window helpers are optional in a build that predates their
      // Swift files; undefined then means "no bundled source".
      WINCAP_SOURCE: swiftSource("wincap"),
      WININPUT_SOURCE: swiftSource("wininput"),
      WINBADGE_SOURCE: swiftSource("winbadge"),
      // The OpenCode transcript plugin rides inside the bundle too, so a copied
      // or relocated bundle still installs and updates it.
      OPENCODE_PLUGIN_SOURCE: JSON.stringify(fs.readFileSync(path.join(cliRoot, "plugins/opencode/phren-transcript.js"), "utf8")),
      // A conductor launch must work from the relocated Hook bundle without
      // depending on the npm package tree still being present.
      CONDUCTOR_SKILL_SOURCE: JSON.stringify(fs.readFileSync(path.join(cliRoot, "starter/global/skills/conductor/SKILL.md"), "utf8")),
    },
  });
  for (const ext of [".js", ".d.ts"]) {
    fs.renameSync(path.join(tempRoot, `index${ext}`), path.join(tempRoot, `main${ext}`));
    fs.renameSync(path.join(tempRoot, `launch${ext}`), path.join(tempRoot, `index${ext}`));
  }
  await bundleShortLived(tempRoot);
  const entryPath = path.join(tempRoot, "index.js");
  if (fs.existsSync(entryPath)) {
    fs.chmodSync(entryPath, 0o755);
  }
  syncTree(tempRoot, distRoot);
} finally {
  rmDir(tempRoot);
}
