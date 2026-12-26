import * as fs from "node:fs";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { EXEC_TIMEOUT_QUICK_MS, readRootManifest } from "../shared.js";
import { readTeamBootstrap } from "../store-registry.js";
import { nonInteractiveGitEnv } from "../utils-helpers.js";

// Git walks up to enclosing repositories. Compare canonical paths, including
// Windows short names and macOS symlinked temporary directories.
export function gitLocation(store: string): "root" | "nested" | undefined {
  try {
    const top = execFileSync("git", ["-C", store, "rev-parse", "--show-toplevel"], {
      env: nonInteractiveGitEnv(), encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: EXEC_TIMEOUT_QUICK_MS,
    }).trimEnd();
    const canonical = (file: string) => process.platform === "win32"
      ? fs.realpathSync.native(file).toLowerCase() : fs.realpathSync(file);
    return canonical(top) === canonical(store) ? "root" : "nested";
  } catch {
    return undefined;
  }
}

export function isStoreGitRoot(store: string): boolean {
  return gitLocation(store) === "root";
}

const rootFiles = new Set(["phren.root.yaml", "machines.yaml", "machines.yaml.bak", "stores.yaml", "computers.yaml", "codex.json",
  ".gitignore", ".gitattributes", ".env", ".machine-id", "phren.SKILL.md", "README.md", "notes.md"]);
const rootDirs = new Set([".config", ".runtime", ".sessions", "global", "profiles", "templates"]);
const projectEntry = /^(?:phren\.project\.yaml|AGENTS\.md|CLAUDE\.md|FINDINGS\.md(?:\.bak)?|tasks\.md|review\.md|truths\.md|summary\.md|REFERENCE\.md|topic-config\.json|(?:settings|config|schedules)\.yaml|(?:notes|journal|dreams|reference|skills)\/.+)$/;

// A committed manifest, or the layout phren used before it had one, is durable
// evidence of a store: its projects may hold any file. Until then an application
// checkout and a new store look alike, so every file `add -A` can stage must be
// one phren writes itself.
export function managesStoreGit(store: string, team = false, initializingEmpty = false): boolean {
  if (!isStoreGitRoot(store)) return false;
  try {
    const stat = (name: string) => fs.lstatSync(path.join(store, name), { throwIfNoEntry: false });
    const root = stat("phren.root.yaml");
    if (root && !root.isFile()) return false;
    const manifest = readRootManifest(store);
    if (root && (manifest?.installMode !== "shared" || manifest.syncMode !== "managed-git")) return false;
    // Only registered teams get this branch. Their callers stage the shared
    // pathspecs and leave even already-staged private files out of the commit.
    const bootstrap = stat(".phren-team.yaml");
    if (bootstrap) return Boolean(team && bootstrap.isFile() && readTeamBootstrap(store)?.name.trim());
    if (!manifest && !initializingEmpty && !(stat("machines.yaml")?.isFile() && stat("global")?.isDirectory())) return false;
    const git = (...args: string[]) => execFileSync("git", args, {
      cwd: store, env: nonInteractiveGitEnv(), encoding: "utf8", timeout: EXEC_TIMEOUT_QUICK_MS,
      stdio: ["ignore", "pipe", "ignore"], maxBuffer: 64 * 1024 * 1024,
    });
    if (git("rev-list", "--all", "--max-count=1")) {
      const committed = new Set(git("ls-tree", "--name-only", "-z", "HEAD").split("\0"));
      if (committed.has("phren.root.yaml") || (committed.has("machines.yaml") && committed.has("global"))) return true;
    }
    const files = git("ls-files", "--cached", "--others", "--exclude-standard", "-z")
      + git("diff", "--cached", "--no-renames", "--name-only", "-z");
    return files.split("\0").every(file => {
      if (!file || rootFiles.has(file)) return true;
      const slash = file.indexOf("/");
      return slash > 0 && (rootDirs.has(file.slice(0, slash)) || projectEntry.test(file.slice(slash + 1)));
    });
  } catch {
    return false;
  }
}
