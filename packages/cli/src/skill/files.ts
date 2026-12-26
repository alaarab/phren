import * as fs from "fs";
import * as path from "path";
import { atomicWriteText, homePath, isRecord } from "../shared.js";
import { findProjectDir } from "../project-locator.js";
import { buildSkillManifest, skillMirrorPath, type SkillManifest } from "./registry.js";
import { setSkillEnabled } from "./state.js";
import { errorMessage } from "../utils.js";
import { isManagedSymlink } from "../link/skills.js";
import { logger } from "../logger.js";
import { getNonPrimaryStores } from "../store-registry.js";

function normalizeSkillRemovalTarget(skillPath: string): string {
  if (!skillPath) return skillPath;
  if (path.basename(skillPath).toLowerCase() === "skill.md") {
    return path.dirname(skillPath);
  }
  return skillPath;
}

/** Every store root whose skills phren links, so a link into a team store counts as phren's own. */
export function managedSkillRoots(phrenPath: string): string[] {
  return [phrenPath, ...getNonPrimaryStores(phrenPath).map((store) => store.path)];
}

function isManagedSkillLink(dest: string, managedRoots: string[]): boolean {
  return managedRoots.some((root) => isManagedSymlink(dest, root));
}

function symlinkManagedSkill(src: string, dest: string, managedRoots: string[]): void {
  try {
    const stat = fs.lstatSync(dest);
    if (stat.isSymbolicLink()) {
      const currentTarget = fs.readlinkSync(dest);
      const resolvedTarget = path.resolve(path.dirname(dest), currentTarget);
      if (resolvedTarget === path.resolve(src)) return;
      if (!isManagedSkillLink(dest, managedRoots)) return;
      fs.unlinkSync(dest);
    } else {
      return;
    }
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }

  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.symlinkSync(src, dest);
}

/** A folder phren made for a flat skill: it holds only a managed SKILL.md link. */
function isManagedSkillFolder(dest: string, managedRoots: string[]): boolean {
  try {
    if (!fs.lstatSync(dest).isDirectory()) return false;
    const entries = fs.readdirSync(dest);
    return entries.length === 1 && entries[0] === "SKILL.md" && isManagedSkillLink(path.join(dest, "SKILL.md"), managedRoots);
  } catch {
    return false;
  }
}

export function removeManagedSkillLink(dest: string, managedRoots: string[]): void {
  try {
    if (isManagedSkillFolder(dest, managedRoots)) {
      fs.unlinkSync(path.join(dest, "SKILL.md"));
      fs.rmdirSync(dest);
      return;
    }
    if (!isManagedSkillLink(dest, managedRoots)) return;
    fs.unlinkSync(dest);
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") logger.debug("skill-files", `removeManagedSkillLink: ${errorMessage(err)}`);
  }
}

function ownsArtifact(file: string, store: string): boolean {
  try {
    if (!fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) return false;
    const data: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!isRecord(data) || !Array.isArray(data.commands) || !Array.isArray(data.problems) ||
        typeof data.generatedAt !== "string" || typeof data.scope !== "string") return false;
    if ("phrenStore" in data) return data.phrenStore === path.resolve(store);
    // Older manifests carry the source paths. The companion command list
    // was generated at exactly the same time and contains the registered subset.
    if (path.basename(file) === "skill-manifest.json") {
      return Array.isArray(data.skills) && data.skills.some(skill =>
        isRecord(skill) && typeof skill.root === "string" && skill.root.startsWith(path.resolve(store) + path.sep));
    }
    const companion = path.join(path.dirname(file), "skill-manifest.json");
    if (!ownsArtifact(companion, store)) return false;
    const manifest: SkillManifest = JSON.parse(fs.readFileSync(companion, "utf8"));
    return data.generatedAt === manifest.generatedAt && data.scope === manifest.scope &&
      JSON.stringify(data.commands) === JSON.stringify(manifest.commands.filter(command => command.registered));
  } catch {
    return false;
  }
}

export function removeSkillArtifacts(store: string, dir: string): void {
  for (const name of ["skill-commands.json", "skill-manifest.json"]) {
    const file = path.join(path.dirname(dir), name);
    if (ownsArtifact(file, store)) fs.unlinkSync(file);
  }
}

function writeSkillArtifacts(store: string, destDir: string, manifest: SkillManifest): void {
  const write = (name: string, content: object) => {
    const file = path.join(path.dirname(destDir), name);
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (stat && !ownsArtifact(file, store)) {
      console.warn(`Kept existing skill metadata: ${file}`);
      return;
    }
    const text = JSON.stringify({ ...content, phrenStore: path.resolve(store) }, null, 2) + "\n";
    if (stat) atomicWriteText(file, text, { mode: stat.mode & 0o777 });
    else fs.writeFileSync(file, text, { flag: "wx" });
  };
  write("skill-commands.json", {
    scope: manifest.scope,
    project: manifest.project,
    generatedAt: manifest.generatedAt,
    commands: manifest.commands.filter(command => command.registered),
    problems: manifest.problems,
  });
  write("skill-manifest.json", manifest);
}

export function syncScopeSkillsToDir(phrenPath: string, scope: string, destDir: string): SkillManifest {
  const manifest = buildSkillManifest(phrenPath, "", scope, destDir);
  const expectedNames = new Set<string>();
  const managedRoots = managedSkillRoots(phrenPath);
  fs.mkdirSync(destDir, { recursive: true });

  for (const skill of manifest.skills) {
    const entryPath = path.join(destDir, skill.name);
    if (!skill.visibleToAgents) {
      removeManagedSkillLink(entryPath, managedRoots);
      continue;
    }
    expectedNames.add(skill.name);
    // A skill that switched between flat and folder leaves the other shape behind.
    if (skill.format === "folder" ? isManagedSkillFolder(entryPath, managedRoots) : isManagedSkillLink(entryPath, managedRoots)) {
      removeManagedSkillLink(entryPath, managedRoots);
    }
    symlinkManagedSkill(skill.root, skillMirrorPath(destDir, skill), managedRoots);
  }

  for (const entry of fs.readdirSync(destDir)) {
    if (expectedNames.has(entry)) continue;
    removeManagedSkillLink(path.join(destDir, entry), managedRoots);
  }

  writeSkillArtifacts(phrenPath, destDir, manifest);
  return manifest;
}

export function syncSkillLinksForScope(phrenPath: string, scope: string): SkillManifest | null {
  if (scope.toLowerCase() === "global") {
    const manifest = syncScopeSkillsToDir(phrenPath, "global", homePath(".claude", "skills"));
    for (const tool of [".agents", ".copilot"]) {
      const dir = homePath(tool, "skills");
      if (fs.existsSync(path.join(path.dirname(dir), "skill-manifest.json"))) syncScopeSkillsToDir(phrenPath, "global", dir);
    }
    return manifest;
  }

  const projectDir = findProjectDir(scope);
  if (!projectDir) return null;
  return syncScopeSkillsToDir(phrenPath, scope, path.join(projectDir, ".claude", "skills"));
}

export function setSkillEnabledAndSync(phrenPath: string, scope: string, name: string, enabled: boolean): void {
  setSkillEnabled(phrenPath, scope, name, enabled);
  syncSkillLinksForScope(phrenPath, scope);
}

export function removeSkillPath(skillPath: string): string {
  const target = normalizeSkillRemovalTarget(skillPath);
  if (!target || !fs.existsSync(target)) return target;

  const stat = fs.lstatSync(target);
  if (stat.isDirectory()) {
    fs.rmSync(target, { recursive: true, force: true });
  } else {
    fs.unlinkSync(target);
  }
  return target;
}
