/**
 * Teardown helpers: remove phren-owned symlinks, wrappers, and repo mirrors.
 *
 * Shared by `phren uninstall` and `phren preset` downgrades. Everything here
 * only ever removes artifacts phren itself created — symlinks that resolve into
 * the store, wrappers carrying the phren marker, and `.git/info/exclude` lines
 * under the phren-managed marker. User-owned files are never touched.
 */
import * as fs from "fs";
import * as path from "path";
import { findPhrenPath, homeDir, homePath, getProjectDirs } from "../phren-paths.js";
import { phrenRootFromGlobalClaudeLink } from "./guard-globals.js";
import { managedSkillRoots, removeManagedSkillLink, removeSkillArtifacts } from "../skill/files.js";
import { isPhrenWrapper } from "../hooks.js";
import { debugLog } from "../shared.js";
import { errorMessage } from "../utils.js";
import { log } from "./shared.js";
import { FINDINGS_FILENAME } from "../data/access.js";
import { getProjectOwnershipMode, readProjectConfig } from "../project-config.js";
import { findProjectDir } from "../project-locator.js";

function agentSkillDirs(): string[] {
  const home = homeDir();
  return [
    homePath(".claude", "skills"),
    path.join(home, ".cursor", "skills"),
    path.join(home, ".copilot", "skills"),
    path.join(home, ".codex", "skills"),
    path.join(home, ".agents", "skills"),
  ];
}

export function generatedRootMemoryPath(): string {
  const home = homeDir();
  const key = home.replace(/[/\\:]/g, "-").replace(/^-/, "");
  return path.join(home, ".claude", "projects", key, "memory", "MEMORY.md");
}

/** Remove only complete managed blocks; surrounding notes and unmarked files survive. */
export function removeGeneratedHomeFiles(): string[] {
  const changed: string[] = [];
  const targets = [
    { file: homePath(".phren-context.md"), start: "<!-- phren-managed -->", end: "<!-- phren-managed -->" },
    { file: generatedRootMemoryPath(), start: "<!-- phren:projects:start -->", end: "<!-- phren:projects:end -->" },
  ];
  for (const { file, start, end } of targets) {
    try {
      // A symlink may point at a user's unrelated file, even if it has a marker.
      if (!fs.existsSync(file) || !fs.lstatSync(file).isFile()) continue;
      const content = fs.readFileSync(file, "utf8");
      const first = content.indexOf(start);
      const last = content.indexOf(end, first + start.length);
      if (first < 0 || last < 0) continue;
      let remaining = content.slice(0, first) + content.slice(last + end.length);
      // This exact introduction is generated alongside the root projects block.
      // Custom introductions and any notes following the block remain intact.
      const generatedIntros = [
        "# Root Memory\n\n## Machine Context\nRead `~/.phren-context.md` for profile, active projects, and sync metadata.\n\n",
        "# Root Memory\n\n## Machine Context\nRead `~/.phren-context.md` for profile, active projects, last sync date.\n\n## Cross-Project Notes\n- Read a project's AGENTS.md before making changes.\n- Per-project memory files (MEMORY-{name}.md) have commands, versions, findings.\n\n",
      ];
      if (file === generatedRootMemoryPath()) {
        const introduction = generatedIntros.find((intro) => remaining.startsWith(intro));
        if (introduction) remaining = remaining.slice(introduction.length);
      }
      if (remaining.trim()) fs.writeFileSync(file, remaining);
      else fs.unlinkSync(file);
      changed.push(file);
      log(`  Removed phren-managed content: ${file}`);
    } catch (err: unknown) {
      debugLog(`removeGeneratedHomeFiles: cleanup failed for ${file}: ${errorMessage(err)}`);
    }
  }
  return changed;
}

/** Remove the phren-owned ~/.claude/CLAUDE.md and copilot-instructions.md symlinks. */
export function removePhrenHomeSymlinks(phrenPath = findPhrenPath()): string[] {
  if (!phrenPath) return [];
  const removed: string[] = [];
  for (const link of [homePath(".claude", "CLAUDE.md"), homePath(".github", "copilot-instructions.md")]) {
    try {
      if (fs.lstatSync(link).isSymbolicLink()) {
        const target = path.resolve(path.dirname(link), fs.readlinkSync(link));
        if (phrenRootFromGlobalClaudeLink(target) !== path.resolve(phrenPath)) {
          log(`  Kept unrelated symlink: ${link}`);
          continue;
        }
        fs.unlinkSync(link);
        log(`  Removed symlink: ${link}`);
        removed.push(link);
      }
    } catch {
      // Missing or a regular file (user-owned) — leave it alone.
    }
  }
  return removed;
}

/** Remove ~/.local/bin/{copilot,cursor,codex,phren} wrappers that carry the phren marker. */
export function removePhrenWrappers(): string[] {
  const removed: string[] = [];
  const localBinDir = path.join(homeDir(), ".local", "bin");
  const tools = ["copilot", "cursor", "codex", "phren"];
  const names = process.platform === "win32" ? [...tools, ...tools.map(tool => tool + ".cmd")] : tools;
  for (const name of names) {
    const tool = name.replace(/\.cmd$/, "");
    const wrapperPath = path.join(localBinDir, name);
    try {
      if (!fs.lstatSync(wrapperPath, { throwIfNoEntry: false })) continue;
      if (!isPhrenWrapper(wrapperPath, tool)) {
        log(`  Kept unrelated launcher: ${wrapperPath}`);
        continue;
      }
      fs.unlinkSync(wrapperPath);
      log(`  Removed ${tool} wrapper (${wrapperPath})`);
      removed.push(wrapperPath);
    } catch (err: unknown) {
      debugLog(`removePhrenWrappers: cleanup failed for ${wrapperPath}: ${errorMessage(err)}`);
    }
  }
  return removed;
}

/** Remove skill symlinks in agent skill dirs that resolve into the phren store, plus manifests. */
export function sweepAgentSkillSymlinks(phrenPath: string): void {
  const roots = managedSkillRoots(phrenPath);
  for (const dir of agentSkillDirs()) {
    try {
      removeSkillArtifacts(phrenPath, dir);
      if (!fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) continue;
      for (const name of fs.readdirSync(dir)) {
        // isManagedSymlink resolves the raw link even if its target is offline.
        removeManagedSkillLink(path.join(dir, name), roots);
      }
    } catch (err) {
      debugLog(`Skill cleanup failed for ${dir}: ${errorMessage(err)}`);
    }
  }
}

/** Remove the given exclude entries (and the phren-managed marker) from a repo's .git/info/exclude. */
export function removeGitExcludes(projectDir: string, entries: string[]): void {
  const excludePath = path.join(projectDir, ".git", "info", "exclude");
  if (!fs.lstatSync(excludePath, { throwIfNoEntry: false })?.isFile()) return;
  try {
    const removeSet = new Set(entries);
    const lines = fs.readFileSync(excludePath, "utf8").split("\n");
    const kept: string[] = [];
    for (let i = 0; i < lines.length; i++) {
      if (lines[i] !== "# phren-managed") {
        kept.push(lines[i]);
        continue;
      }
      // Respect both boundaries when present. Older blocks end at the
      // first line that is not one of the removed mirrors.
      const start = i;
      const end = lines.indexOf("# end phren-managed", start + 1);
      const nextBlock = lines.indexOf("# phren-managed", start + 1);
      if (end >= 0 && (nextBlock < 0 || nextBlock > end)) {
        const remaining = lines.slice(start + 1, end).filter(line => !removeSet.has(line));
        if (remaining.length) kept.push(lines[start], ...remaining, lines[end]);
        i = end;
      } else {
        for (let j = start + 1; j < lines.length && removeSet.has(lines[j]); j++) i = j;
        if (i === start) kept.push(lines[start]);
      }
    }
    const next = kept.join("\n");
    if (next !== lines.join("\n")) {
      fs.writeFileSync(excludePath, next);
      log(`  Cleaned phren entries from ${excludePath}`);
    }
  } catch (err: unknown) {
    debugLog(`removeGitExcludes: failed for ${projectDir}: ${errorMessage(err)}`);
  }
}

/**
 * Remove per-project repo mirror symlinks (AGENTS.md, REFERENCE.md, findings,
 * AGENTS.md, CLAUDE-*.md, .github/copilot-instructions.md, .claude/skills/*) that
 * phren created in phren-managed repos, and strip the matching exclude lines.
 * Only removes symlinks that resolve back into the phren store.
 */
export function sweepProjectMirrors(phrenPath: string): void {
  const roots = managedSkillRoots(phrenPath);
  const resolvedPhren = path.resolve(phrenPath);
  // realpathSync resolves symlinks in the store's own path too (macOS /var ->
  // /private/var), so compare a link's real target with the store's real path.
  let realPhren = resolvedPhren;
  try { realPhren = fs.realpathSync(phrenPath); } catch { /* store missing: keep the resolved path */ }
  const inStore = (p: string, root: string) => p.startsWith(root + path.sep) || p === root;
  const resolvesIntoStore = (p: string): boolean => {
    try {
      return inStore(fs.realpathSync(p), realPhren);
    } catch {
      // Broken symlink — check its raw (unresolved) target.
      try {
        const raw = fs.readlinkSync(p);
        const resolved = path.resolve(path.dirname(p), raw);
        return inStore(resolved, resolvedPhren) || inStore(resolved, realPhren);
      } catch {
        return false;
      }
    }
  };

  for (const projectDir of getProjectDirs(phrenPath)) {
    const project = path.basename(projectDir);
    if (project === "global") continue;
    let ownership: string;
    try {
      const config = readProjectConfig(phrenPath, project);
      ownership = getProjectOwnershipMode(phrenPath, project, config);
    } catch (err: unknown) {
      debugLog(`sweepProjectMirrors: config read failed for ${project}: ${errorMessage(err)}`);
      continue;
    }
    if (ownership !== "phren-managed") continue;
    const repo = findProjectDir(project);
    if (!repo || !fs.existsSync(repo)) continue;

    const removedEntries: string[] = [];
    const removeMirror = (relPath: string) => {
      const full = path.join(repo, relPath);
      let stat: fs.Stats;
      try {
        stat = fs.lstatSync(full);
      } catch {
        return;
      }
      if (!stat.isSymbolicLink()) return;
      if (!resolvesIntoStore(full)) return;
      try {
        fs.unlinkSync(full);
        log(`  Removed repo mirror: ${full}`);
        removedEntries.push(relPath);
      } catch (err: unknown) {
        debugLog(`sweepProjectMirrors: could not remove ${full}: ${errorMessage(err)}`);
      }
    };

    // Fixed mirror files.
    for (const f of ["AGENTS.md", "CLAUDE.md", "REFERENCE.md", FINDINGS_FILENAME, path.join(".github", "copilot-instructions.md")]) {
      removeMirror(f);
    }
    // CLAUDE-*.md split files.
    try {
      for (const f of fs.readdirSync(repo)) {
        if (/^CLAUDE-.+\.md$/.test(f)) removeMirror(f);
      }
    } catch { /* repo unreadable — skip */ }
    // Project skill symlinks under .claude/skills.
    const skillsDir = path.join(repo, ".claude", "skills");
    if (fs.lstatSync(path.dirname(skillsDir), { throwIfNoEntry: false })?.isDirectory()) {
      removeSkillArtifacts(phrenPath, skillsDir);
      if (fs.lstatSync(skillsDir, { throwIfNoEntry: false })?.isDirectory()) {
        for (const name of fs.readdirSync(skillsDir)) {
          removeManagedSkillLink(path.join(skillsDir, name), roots);
        }
      }
    }

    if (removedEntries.length > 0) removeGitExcludes(repo, removedEntries);
  }
}
