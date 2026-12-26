import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { atomicWriteText, forgetWalkUpStore, readRootManifest, ROOT_MANIFEST_FILENAME } from "../phren-paths.js";
import { withFileLock } from "../governance/locks.js";
import { ROOT } from "../package-metadata.js";

const STARTER_DIR = path.join(ROOT, "starter");
const log = (message: string) => process.stdout.write(message + "\n");

export function readInitManifest(root: string) {
  const stat = fs.lstatSync(path.join(root, ROOT_MANIFEST_FILENAME), { throwIfNoEntry: false });
  if (!stat) return null;
  const manifest = stat.isFile() && readRootManifest(root);
  if (!manifest) throw new Error("Cannot verify phren.root.yaml. Left it unchanged.");
  return manifest;
}

const receipt = ".runtime/init-files.json";
const storeDirs = new Set(["global", "profiles", "templates", ".runtime", ".config", ".sessions"]);
const projectFiles = new Set(["topic-config.json", "AGENTS.md", "CLAUDE.md", "FINDINGS.md", "tasks.md", "summary.md", "REFERENCE.md", "phren.project.yaml"]);

// Visit actual directory entries, never a path supplied by a receipt. Do not
// descend into unrelated checkouts, symlinks or an existing Git database.
function contents(root: string, ownGit: boolean, recorded?: Set<string>): Map<string, boolean> {
  const paths = new Map<string, boolean>();
  const projects = new Set(Array.from(recorded ?? [], name => name.split("/")[0]));
  function visit(dir: string, prefix: string) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const name = prefix + entry.name;
      const file = path.join(dir, entry.name);
      if (entry.isSymbolicLink() || (!entry.isDirectory() && !entry.isFile())) {
        if (prefix.startsWith(".git/")) paths.set(name, false);
        continue;
      }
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
          if (recorded && (projects.has(name) || paths.has(name + "/phren.project.yaml"))) {
            for (const sub of ["notes", "journal", "reference", "dreams"]) {
              const child = path.join(file, sub);
              if (!fs.lstatSync(child, { throwIfNoEntry: false })?.isDirectory()) continue;
              paths.set(name + "/" + sub, true);
              visit(child, name + "/" + sub + "/");
            }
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
  gitDigest?: string;
  acceptedWalkUp?: boolean;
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

// Extend the same receipt after setup. Only record destinations that did
// not exist before this operation, never their pre-existing neighbours.
export function trackStoreWrites(root: string, ...targets: string[]): () => void {
  const file = path.join(root, receipt);
  const missing = new Set<string>();
  if (fs.lstatSync(path.join(root, ".runtime"), { throwIfNoEntry: false })?.isDirectory() &&
      fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) {
    for (const target of targets) {
      const rel = path.relative(root, target);
      if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) continue;
      let current = root;
      for (const part of rel.split(path.sep)) {
        current = path.join(current, part);
        const stat = fs.lstatSync(current, { throwIfNoEntry: false });
        if (!stat) missing.add(current);
        else if (!stat.isDirectory()) break;
      }
    }
  }
  return () => {
    if (!missing.size) return;
    try {
      withFileLock(file, () => {
        const saved = readReceipt(root);
        if (!saved) return;
        const files = new Set(saved.files);
        for (const target of missing) {
          const stat = fs.lstatSync(target, { throwIfNoEntry: false });
          if (stat?.isDirectory() || stat?.isFile()) files.add(path.relative(root, target).split(path.sep).join("/"));
        }
        saved.files = [...files];
        atomicWriteText(file, JSON.stringify(saved) + "\n");
      });
    } catch {
      console.warn("Could not record generated files in " + file);
    }
  };
}

export function trackProjectRegistration(root: string, dir: string): () => void {
  return trackStoreWrites(root, ...[...projectFiles].map(name => path.join(dir, name)));
}

// Before receipts, only the store layout and shipped starter identify files.
// A matching directory name never authorizes deleting all its contents.
function legacyPath(name: string, directory: boolean, root: string): boolean {
  if (directory) return storeDirs.has(name) || name.startsWith("global/skills/") || name === "global/skills"
    || fs.existsSync(path.join(root, name, "phren.project.yaml"));
  if (name === ROOT_MANIFEST_FILENAME) return Boolean(readRootManifest(root));
  const starter = path.join(STARTER_DIR, name);
  return Boolean(fs.lstatSync(starter, { throwIfNoEntry: false })?.isFile() &&
    fs.readFileSync(starter).equals(fs.readFileSync(path.join(root, name))));
}

// A fresh git init produces a small, fixed set of regular files. Any new
// entry, missing path, symlink or in-place edit invalidates that snapshot.
function gitDigest(root: string, paths: Map<string, boolean>, files: Set<string>): string | undefined {
  const hash = createHash("sha256");
  for (const name of [...paths.keys()].filter(p => p.startsWith(".git/")).sort()) {
    if (!files.has(name)) return undefined;
    const file = path.join(root, name);
    const stat = fs.lstatSync(file);
    hash.update(JSON.stringify([name, stat.mode, stat.isDirectory() ? null : stat.size]));
    if (stat.isFile()) hash.update(fs.readFileSync(file));
    else if (!stat.isDirectory()) return undefined;
  }
  return hash.digest("hex");
}

export function trackInitFiles(root: string, dedicated = false): (acceptedWalkUp?: boolean) => void {
  const previous = readReceipt(root);
  const ownGit = !fs.lstatSync(path.join(root, ".git"), { throwIfNoEntry: false });
  const before = contents(root, false);
  const files = new Set(previous?.files);
  const existingProjects = previous?.existingProjects ?? [...before.keys()]
    .filter(name => /^[^/]+\/phren\.project\.yaml$/.test(name)).map(name => name.split("/")[0]);
  if (!previous && before.has(ROOT_MANIFEST_FILENAME)) {
    for (const [name, dir] of before) if (legacyPath(name, dir, root)) files.add(name);
  }
  return (acceptedWalkUp = false) => {
    const after = contents(root, ownGit);
    for (const name of after.keys()) {
      if (!before.has(name)) files.add(name);
    }
    const saved: InitReceipt = { ...previous, version: 1, files: [...files], existingProjects, dedicated: previous?.dedicated ?? dedicated };
    if (acceptedWalkUp || previous?.acceptedWalkUp) saved.acceptedWalkUp = true;
    saved.gitDigest = ownGit && after.has(".git") ? gitDigest(root, after, files) : previous?.gitDigest;
    atomicWriteText(path.join(root, receipt), JSON.stringify(saved) + "\n");
  };
}

export function removeStoreFiles(root: string): void {
  const previous = readReceipt(root);
  const files = new Set(previous?.files);
  const paths = contents(root, files.has(".git"), files);
  if (previous?.acceptedWalkUp && readRootManifest(root)?.installMode === "project-local") forgetWalkUpStore(root);
  const keepGit = !previous?.gitDigest || gitDigest(root, paths, files) !== previous.gitDigest;
  const remove = [...paths].filter(([name, dir]) => {
    if (keepGit && (name === ".git" || name.startsWith(".git/"))) return false;
    if (dir && storeDirs.has(name)) return true;
    if (files.has(name) || name === receipt) return true;
    // Topic archives carry a generator marker even on other computers.
    if (!dir && /^[^/]+\/reference\/topics\/[^/]+\.md$/.test(name)) {
      const text = fs.readFileSync(path.join(root, name), "utf8");
      if (name.endsWith(".older.md")) {
        const original = path.basename(name, ".older.md") + ".md";
        return text.split("\n")[2]?.startsWith("Sections moved here from " + original + " once it passed ") === true;
      }
      return text.split("\n")[2] === "<!-- phren:auto-topic slug=" + path.basename(name, ".md") + " -->";
    }
    return !previous && legacyPath(name, dir, root);
  });
  // Children before parents. Never recurse through a directory being removed.
  for (const [name, dir] of remove.reverse()) {
    const file = path.join(root, name);
    if (!dir) fs.unlinkSync(file);
    else if (!fs.readdirSync(file).length) fs.rmdirSync(file);
  }
  if (fs.readdirSync(root).length) {
    const report = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const file = path.join(dir, entry.name);
        const name = path.relative(root, file).split(path.sep).join("/");
        if (entry.isDirectory() && paths.has(name) && fs.readdirSync(file).length) report(file);
        else log("  Kept " + file);
      }
    };
    report(root);
  } else {
    fs.rmdirSync(root);
    log("  Removed " + root);
  }
}
