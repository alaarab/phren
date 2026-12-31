#!/usr/bin/env node
// Builds the desktop installers. Run after building @phren/cli,
// @phren/desktop-kit and @phren/desktop (and optionally @phren/desktop-editor):
//   node packages/desktop/scripts/package.mjs [electron-builder args, e.g. --mac]
//
// electron-builder does not follow pnpm's workspace links, so this stages a
// self-contained copy of the package first: `pnpm deploy` with a hoisted
// node_modules, which copies @phren/cli and @phren/desktop-kit in as plain
// folders. Installers land in packages/desktop/release/.
import { prepareCommand } from "../../cli/dist/process-launch.js";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const pkgDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const root = path.resolve(pkgDir, "../..");
const stage = path.join(pkgDir, ".stage");
const require = createRequire(path.join(pkgDir, "package.json"));

for (const file of ["dist/src/main.js", "../desktop-kit/dist/index.js", "../cli/dist/memory-ui-graph.runtime.js"]) {
  if (!existsSync(path.join(pkgDir, file))) {
    console.error(`Missing ${file}: build @phren/cli, @phren/desktop-kit and @phren/desktop first.`);
    process.exit(1);
  }
}
if (!existsSync(path.join(pkgDir, "ui/editor-host"))) {
  console.warn("No ui/editor-host: the app will open files in plain Monaco. Build @phren/desktop-editor to include VS Code's editor.");
}

// The release workflow passes every signing secret, set or not, and an unset
// one arrives as an empty string. electron-builder takes an empty CSC_LINK as
// a certificate path, resolves it to the project folder and fails ("not a
// file"); dropped, the build signs ad hoc as intended.
for (const name of ["CSC_LINK", "CSC_KEY_PASSWORD", "CSC_NAME", "APPLE_ID", "APPLE_APP_SPECIFIC_PASSWORD", "APPLE_TEAM_ID"]) {
  if (process.env[name] === "") delete process.env[name];
}

const pnpm = process.env.npm_execpath;
const deploy = ["--filter", "@phren/desktop", "deploy", "--prod", "--config.node-linker=hoisted", stage];
const run = pnpm && /[\\/]pnpm\.[cm]?js$/i.test(pnpm)
  ? prepareCommand(process.execPath, [pnpm, ...deploy])
  : prepareCommand("pnpm", deploy);

rmSync(stage, { recursive: true, force: true });
execFileSync(run.command, run.args, { cwd: root, stdio: "inherit", windowsVerbatimArguments: run.windowsVerbatimArguments });
// Without the workspace files, electron-builder reads the staged tree as a
// plain npm project instead of asking pnpm about a workspace it is not in.
for (const file of ["pnpm-lock.yaml", "pnpm-workspace.yaml"]) rmSync(path.join(stage, file), { force: true });
// node-pty's npm tarball ships its macOS spawn-helper without the execute
// bit. The daemon fixes that at runtime from a checkout, but inside a signed,
// possibly read-only app bundle it has to be right before signing.
const prebuilds = path.join(stage, "node_modules/node-pty/prebuilds");
for (const dir of existsSync(prebuilds) ? readdirSync(prebuilds) : []) {
  const helper = path.join(prebuilds, dir, "spawn-helper");
  if (existsSync(helper)) chmodSync(helper, 0o755);
}

// The app's What's new reads latest*.yml, so this version's changelog lines go in there.
// Plain text, and no headings: the app shows the first 12 lines as they are.
const { version } = require("./package.json");
const section = readFileSync(path.join(pkgDir, "CHANGELOG.md"), "utf8").split(/^## /m).find((part) => part.startsWith(`[${version}]`)) ?? "";
const notes = section.split(/\r?\n/).filter((line) => line.startsWith("- ")).map((line) => line.replace(/\*\*|`/g, ""));
if (!notes.length) {
  console.error(`packages/desktop/CHANGELOG.md has no notes for ${version}.`);
  process.exit(1);
}
const notesFile = path.join(stage, "release-notes.md");
writeFileSync(notesFile, `${notes.join("\n")}\n`);

const electronVersion = require("electron/package.json").version;
const builder = path.join(path.dirname(require.resolve("electron-builder/package.json")), "cli.js");
const args = [
  builder,
  "--projectDir", stage,
  "--config", path.join(pkgDir, "electron-builder.yml"),
  `-c.electronVersion=${electronVersion}`,
  `-c.directories.output=${path.join(pkgDir, "release")}`,
  `-c.directories.buildResources=${path.join(pkgDir, "build")}`,
  `-c.releaseInfo.releaseNotesFile=${notesFile}`,
  "--publish", "never",
  // Without a Developer ID (CSC_LINK / CSC_NAME), sign ad hoc: Apple Silicon
  // refuses to launch an app whose signature electron-builder left broken.
  ...(process.env.CSC_LINK || process.env.CSC_NAME ? [] : ["-c.mac.identity=-"]),
  ...process.argv.slice(2),
];
execFileSync(process.execPath, args, { cwd: pkgDir, stdio: "inherit" });
