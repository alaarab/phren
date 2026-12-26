import * as fs from "node:fs";
import * as path from "node:path";
import { atomicWriteText, ROOT_MANIFEST_FILENAME } from "../phren-paths.js";
import { log, STARTER_DIR } from "./shared.js";

const receipt = ".runtime/init-files.json";
const storeDirs = new Set(["global", "profiles", "templates", ".runtime", ".config", ".sessions"]);
const projectFiles = new Set(["topic-config.json", "AGENTS.md", "CLAUDE.md", "FINDINGS.md", "tasks.md", "summary.md", "REFERENCE.md", "phren.project.yaml"]);

// Visit actual directory entries, never a path supplied by a receipt. Do not
// descend into unrelated checkouts, symlinks or an existing Git database.
function contents(root: string, ownGit: boolean): Map<string, boolean> {
  const paths = new Map<string, boolean>();
  function visit(dir: string, prefix: string) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const name = prefix + entry.name;
      const file = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (!prefix && !storeDirs.has(name) && !(ownGit && name === ".git")) {
          if (name.startsWith(".")) continue;
          // Bootstrap may turn an existing ordinary folder into a project.
          // Never claim that folder or any unrecognized files in it.
          paths.set(name, true);
          for (const leaf of projectFiles) {
            const stat = fs.lstatSync(path.join(file, leaf), { throwIfNoEntry: false });
            if (stat?.isFile()) paths.set(name + "/" + leaf, false);
          }
          continue;
        }
        paths.set(name, true);
        visit(file, name + "/");
      } else if (entry.isFile() && (prefix || [
        ROOT_MANIFEST_FILENAME, "machines.yaml", "machines.yaml.bak", "phren.SKILL.md",
        ".env", ".gitignore", "README.md", "stores.yaml",
      ].includes(name))) paths.set(name, false);
    }
  }
  if (fs.existsSync(root)) visit(root, "");
  return paths;
}

interface InitReceipt {
  version: 1;
  files: string[];
  dedicated?: boolean;
  existingProjects?: string[];
}

function readReceipt(root: string): InitReceipt | undefined {
  const runtime = fs.lstatSync(path.join(root, ".runtime"), { throwIfNoEntry: false });
  if (runtime && !runtime.isDirectory()) throw new Error("Kept non-directory .runtime.");
  const file = path.join(root, receipt);
  if (!fs.lstatSync(file, { throwIfNoEntry: false })) return undefined;
  if (!fs.lstatSync(file).isFile()) throw new Error("Invalid init file list. Left store unchanged.");
  const data = JSON.parse(fs.readFileSync(file, "utf8"));
  if (data?.version !== 1 || !Array.isArray(data.files) || !data.files.every((f: unknown) => typeof f === "string")) {
    throw new Error("Invalid init file list. Left store unchanged.");
  }
  return data;
}

export function initializedEmptyStore(root: string): boolean | undefined {
  const saved = readReceipt(root);
  return saved && saved.dedicated === true;
}

// Before receipts, only the store layout and shipped starter identify files.
// A matching directory name never authorizes deleting all its contents.
function legacyPath(name: string, directory: boolean, root: string): boolean {
  if (directory) return storeDirs.has(name) || name.startsWith("global/skills/") || name === "global/skills"
    || fs.existsSync(path.join(root, name, "phren.project.yaml"));
  if (name === ROOT_MANIFEST_FILENAME || name === "phren.SKILL.md") return true;
  if (/^global\/(?:AGENTS|CLAUDE)\.md$/.test(name)) return true;
  if (/^\.config\/(?:modules\.yaml|(?:retention|workflow|index)-policy\.json)$/.test(name)) return true;
  if (/^\.runtime\/(?:install-preferences|module-starters|runtime-health)\.json$/.test(name)) return true;
  const [project, file, rest] = name.split("/");
  if (!rest && projectFiles.has(file) && fs.existsSync(path.join(root, project, "phren.project.yaml"))) return true;
  const starter = path.join(STARTER_DIR, name);
  return Boolean(fs.lstatSync(starter, { throwIfNoEntry: false })?.isFile() &&
    fs.readFileSync(starter).equals(fs.readFileSync(path.join(root, name))));
}

export function trackInitFiles(root: string, dedicated = false): () => void {
  const previous = readReceipt(root);
  const ownGit = !fs.lstatSync(path.join(root, ".git"), { throwIfNoEntry: false });
  const before = contents(root, false);
  const files = new Set(previous?.files);
  const existingProjects = previous?.existingProjects ?? [...before.keys()]
    .filter(name => /^[^/]+\/phren\.project\.yaml$/.test(name)).map(name => name.split("/")[0]);
  if (!previous && before.has(ROOT_MANIFEST_FILENAME)) {
    for (const [name, dir] of before) if (legacyPath(name, dir, root)) files.add(name);
  }
  return () => {
    for (const name of contents(root, ownGit).keys()) {
      if (!before.has(name)) files.add(name);
    }
    const saved: InitReceipt = { version: 1, files: [...files], existingProjects, dedicated: previous?.dedicated ?? dedicated };
    atomicWriteText(path.join(root, receipt), JSON.stringify(saved) + "\n");
  };
}

export function removeStoreFiles(root: string): void {
  const previous = readReceipt(root);
  const files = new Set(previous?.files);
  const paths = contents(root, files.has(".git"));
  // A repository which has acquired history or user hooks is no longer
  // just the empty Git metadata created at init. Leave it intact.
  const keepGit = [...paths.keys()].some(name => name.startsWith(".git/") && !files.has(name));
  const remove = [...paths].filter(([name, dir]) => {
    if (keepGit && (name === ".git" || name.startsWith(".git/"))) return false;
    const top = name.split("/")[0];
    // Phren alone writes its runtime folders. In a store that began empty, that holds for the whole layout.
    if (top === ".runtime" || top === ".sessions" || (previous?.dedicated && storeDirs.has(top))) return true;
    if (!previous) return legacyPath(name, dir, root);
    if (files.has(name) || name === receipt) return true;
    // Project files added after init are managed only in a registered project.
    const [project, leaf, rest] = name.split("/");
    if (previous.existingProjects?.includes(project) || !paths.has(project + "/phren.project.yaml") || rest !== undefined) return false;
    return dir ? !leaf : projectFiles.has(leaf) && !files.has(project + "/phren.project.yaml");
  });
  // Children before parents. Never recurse through a directory being removed.
  for (const [name, dir] of remove.reverse()) {
    const file = path.join(root, name);
    if (!dir) fs.unlinkSync(file);
    else if (!fs.readdirSync(file).length) fs.rmdirSync(file);
  }
  if (fs.readdirSync(root).length) {
    log("  Kept " + root + " because it contains other files.");
  } else {
    fs.rmdirSync(root);
    log("  Removed " + root);
  }
}
