import { createHash } from "node:crypto";
import * as fs from "fs";
import * as path from "path";
import * as yaml from "js-yaml";
import { loadYamlDocument } from "../phren-core.js";
import { isValidProjectName } from "../utils.js";
import { atomicWriteText, homeDir, homePath, runtimeFile } from "../shared.js";
import { FINDINGS_FILENAME } from "../data/access.js";
import { registeredStoreIdentity } from "../store-registry.js";
import { log } from "../init/shared.js";

function contextFilePath(): string {
  return homePath(".phren-context.md");
}

export function claudeProjectKey(): string {
  return homeDir().replace(/[/\\:]/g, "-").replace(/^-/, "");
}

function displayName(slug: string): string {
  if (!slug) return "";
  return slug.split("-").map(w => w[0]?.toUpperCase() + w.slice(1)).join(" ");
}

function allKnownProjects(phrenPath: string): string[] {
  const profilesDir = path.join(phrenPath, "profiles");
  if (!fs.existsSync(profilesDir)) return [];
  const projects = new Set<string>();
  for (const f of fs.readdirSync(profilesDir)) {
    if (!f.endsWith(".yaml")) continue;
    const data = loadYamlDocument<{ projects?: string[] }>(fs.readFileSync(path.join(profilesDir, f), "utf8"), (text) => yaml.load(text, { schema: yaml.CORE_SCHEMA }));
    for (const p of (data?.projects ?? [])) projects.add(p);
  }
  return [...projects].sort();
}

// ── Context file writing ────────────────────────────────────────────────────

function writeContextFile(managedContent: string) {
  const contextFile = contextFilePath();
  const marker = "<!-- phren-managed -->";
  const wrapped = `${marker}\n${managedContent}\n${marker}`;
  const stat = fs.lstatSync(contextFile, { throwIfNoEntry: false });
  if (!stat) {
    fs.writeFileSync(contextFile, wrapped + "\n", { flag: "wx" });
  } else {
    const parts = stat.isFile() ? fs.readFileSync(contextFile, "utf8").split(marker) : [];
    if (parts.length !== 3) {
      log(`  Kept ${contextFile}. Cannot identify one complete managed block.`);
      return;
    }
    atomicWriteText(contextFile, parts[0] + wrapped + parts[2], { mode: stat.mode & 0o777 });
  }
  log(`  wrote ${contextFile}`);
}

function formatMcpStatus(status: string): string {
  if (status === "installed" || status === "already_configured") {
    return "MCP: active (search_knowledge, get_project_summary, list_projects)";
  }
  if (status === "disabled" || status === "already_disabled") {
    return "MCP: disabled (hooks-only fallback active)";
  }
  if (status === "not_built") return "MCP: not built. Run: cd mcp && npm install && npm run build";
  return "";
}

export function writeContextDefault(machine: string, profile: string, mcpStatus: string, projects: string[], phrenPath: string) {
  const all = allKnownProjects(phrenPath);
  const inactive = all.filter(p => !projects.includes(p));
  const mcpLine = formatMcpStatus(mcpStatus);
  const lines = [
    "# phren context",
    `Machine: ${machine}`,
    `Profile: ${profile}`,
    `Active projects: ${projects.join(", ")}`,
    `Not on this machine: ${inactive.length ? inactive.join(", ") : "none"}`,
    ...(mcpLine ? [mcpLine] : []),
    `Last synced: ${new Date().toISOString().slice(0, 10)}`,
  ];
  writeContextFile(lines.join("\n"));
}

export function writeContextDebugging(machine: string, profile: string, mcpStatus: string, projects: string[], phrenPath: string) {
  const mcpLine = formatMcpStatus(mcpStatus);
  let content = [
    "# phren context (debugging)",
    `Machine: ${machine}`,
    `Profile: ${profile}`,
    `Last synced: ${new Date().toISOString().slice(0, 10)}`,
    ...(mcpLine ? [mcpLine] : []),
  ].join("\n") + "\n\n## Project Findings\n";

  const MAX_FILE_BYTES = 50 * 1024;
  for (const project of projects) {
    if (project === "global") continue;
    const findings = path.join(phrenPath, project, FINDINGS_FILENAME);
    if (fs.existsSync(findings)) {
      let body = fs.readFileSync(findings, "utf8");
      if (body.length > MAX_FILE_BYTES) {
        body = body.slice(-MAX_FILE_BYTES);
        const firstNewline = body.indexOf("\n");
        if (firstNewline !== -1) body = body.slice(firstNewline + 1);
        body = `(truncated to most recent entries)\n${body}`;
      }
      content += `\n### ${project}\n${body}\n`;
    }
  }
  writeContextFile(content);
}

export function writeContextPlanning(machine: string, profile: string, mcpStatus: string, projects: string[], phrenPath: string) {
  const mcpLine = formatMcpStatus(mcpStatus);
  let content = [
    "# phren context (planning)",
    `Machine: ${machine}`,
    `Profile: ${profile}`,
    `Last synced: ${new Date().toISOString().slice(0, 10)}`,
    ...(mcpLine ? [mcpLine] : []),
  ].join("\n");

  const MAX_CONTEXT_BYTES = 100 * 1024;
  for (const project of projects) {
    if (project === "global") continue;
    if (content.length >= MAX_CONTEXT_BYTES) {
      content += `\n\n(remaining projects truncated, context size limit reached)\n`;
      break;
    }
    const summaryFile = path.join(phrenPath, project, "summary.md");
    if (!fs.existsSync(summaryFile)) continue;
    content += `\n\n## ${project}\n`;
    if (fs.existsSync(summaryFile)) content += fs.readFileSync(summaryFile, "utf8") + "\n";
  }
  writeContextFile(content);
}

export function writeContextClean(machine: string, profile: string, mcpStatus: string, projects: string[]) {
  const mcpLine = formatMcpStatus(mcpStatus);
  let content = `# phren context (clean)\nMachine: ${machine} | Profile: ${profile} | Projects: ${projects.join(", ")}\n`;
  if (mcpLine) content += mcpLine + "\n";
  writeContextFile(content);
}

// ── Memory management ───────────────────────────────────────────────────────

const notesHash = (text: string) => createHash("sha256").update(text).digest("hex");

function memoryOwner(store: string) {
  // A new checkout can replace another store at the same path.
  const id = registeredStoreIdentity(store);
  const info = fs.statSync(store);
  const identity = id ?? `${info.ino}:${info.birthtimeMs}`;
  return `<!-- phren:store:${notesHash(fs.realpathSync(store) + ":" + identity)} -->`;
}

function ownsMemory(owner: string, file: string, content: string) {
  if (content.startsWith(owner + "\n")) return true;
  console.warn(`Skipping ${file}: cannot verify that this store owns the memory file.`);
  return false;
}

function writeMemory(file: string, text: string) {
  const target = fs.lstatSync(file, { throwIfNoEntry: false }) ? fs.realpathSync(file) : file;
  atomicWriteText(target, text, { mode: fs.existsSync(target) ? fs.statSync(target).mode & 0o777 : 0o600 });
}

export function readBackNativeMemory(phrenPath: string, projects: string[], refresh = true) {
  const projectKey = claudeProjectKey();
  const memoryDir = homePath(".claude", "projects", projectKey, "memory");
  if (!fs.existsSync(memoryDir)) return;
  const owner = memoryOwner(phrenPath);

  for (const project of projects) {
    if (project === "global") continue;
    if (!isValidProjectName(project)) {
      log(`  skip native memory sync for invalid project name: ${project}`);
      continue;
    }
    const nativeFile = path.join(memoryDir, `MEMORY-${project}.md`);
    if (!fs.existsSync(nativeFile)) continue;

    const content = fs.readFileSync(nativeFile, "utf8");
    if (!ownsMemory(owner, nativeFile, content)) continue;
    const offset = Math.max(0, content.indexOf("<!-- phren:summary:end -->"));
    const notesMatch = /^## Notes\n(?:<!-- Session findings, patterns, decisions -->\n?)?/m.exec(content.slice(offset));
    if (!notesMatch) continue;
    const start = offset + notesMatch.index + notesMatch[0].length;
    const notes = content.slice(start).trim();
    const targetFile = path.join(phrenPath, project, "native-notes.md");
    const existing = fs.existsSync(targetFile) ? fs.readFileSync(targetFile, "utf8").trim() : "";
    // Without self-heal we cannot publish a merge back to Claude. Keep one-way readback.
    if (!refresh) {
      if (notes && notes !== existing) {
        fs.mkdirSync(path.dirname(targetFile), { recursive: true });
        writeMemory(targetFile, notes + "\n");
        log(`  synced native memory notes for ${project}`);
      }
      continue;
    }
    if (!notes && !existing) continue;

    const baseline = runtimeFile(phrenPath, `native-notes-${notesHash(nativeFile)}`);
    const last = fs.existsSync(baseline) ? fs.readFileSync(baseline, "utf8") : "";
    let merged = notes;
    if (existing !== notes) {
      if (!notes || last === notesHash(notes)) {
        if (!existing) continue;
        merged = existing;
      } else {
        // Merge only appends to the same verified block of complete lines.
        if (existing && last !== notesHash(existing)) {
          let shared = 0;
          for (let i = 0; i < Math.min(existing.length, notes.length) && existing[i] === notes[i]; i++) {
            if (notes[i] === "\n") shared = i;
          }
          if (!shared || notesHash(notes.slice(0, shared)) !== last) {
            console.warn(`Skipping ${targetFile}: notes differ from ${nativeFile}. Reconcile both files before linking again.`);
            continue;
          }
          merged = existing + notes.slice(shared);
        }
        if (merged !== existing) {
          writeMemory(targetFile, merged + "\n");
          log(`  synced native memory notes for ${project}`);
        }
      }
      if (merged !== notes) {
        writeMemory(nativeFile, content.slice(0, start) + merged + "\n");
      }
    }
    if (last !== notesHash(merged)) atomicWriteText(baseline, notesHash(merged));
  }
}

export function rebuildMemory(phrenPath: string, projects: string[]) {
  const projectKey = claudeProjectKey();
  const memoryDir = homePath(".claude", "projects", projectKey, "memory");
  const memoryFile = path.join(memoryDir, "MEMORY.md");

  const hasSummaries = projects.some(p =>
    p !== "global" && fs.existsSync(path.join(phrenPath, p, "summary.md"))
  );
  if (!hasSummaries) return;

  fs.mkdirSync(memoryDir, { recursive: true });

  const existing = fs.existsSync(memoryFile) ? fs.readFileSync(memoryFile, "utf8") : "";
  const projectsStart = "<!-- phren:projects:start -->";
  const projectsEnd = "<!-- phren:projects:end -->";

  const owner = memoryOwner(phrenPath);
  let conflict = false;
  let managed = "<!-- phren:projects:start -->\n<!-- Auto-generated by phren link. Do not edit below this line. -->\n\n## Active Projects\n\n| Project | What | Memory |\n|---------|------|--------|\n";
  for (const project of projects) {
    if (project === "global") continue;
    const summaryFile = path.join(phrenPath, project, "summary.md");
    if (!fs.existsSync(summaryFile)) continue;
    const summary = fs.readFileSync(summaryFile, "utf8");
    const whatMatch = summary.match(/^\*\*What:\*\*\s*(.+)/m);
    const what = whatMatch?.[1]?.trim() ?? "(see summary)";
    managed += `| ${displayName(project)} | ${what} | MEMORY-${project}.md |\n`;
  }
  managed += "\n<!-- phren:projects:end -->";

  const freshHeader = "# Root Memory\n\n## Machine Context\nRead `~/.phren-context.md` for profile, active projects, last sync date.\n\n## Cross-Project Notes\n- Read a project's AGENTS.md before making changes.\n- Per-project memory files (MEMORY-{name}.md) have commands, versions, findings.\n\n";
  const start = existing.indexOf(projectsStart);
  const end = existing.indexOf(projectsEnd);
  let updated = existing;
  if (start === -1 && end === -1) {
    // A preset downgrade removes our block but leaves the owner's notes.
    // An unmarked file is user content, not an empty generated header.
    const header = existing || freshHeader;
    const separator = header.endsWith("\n\n") ? "" : header.endsWith("\n") ? "\n" : "\n\n";
    updated = header + separator + managed + "\n";
  } else if (start !== -1 && end > start) {
    updated = existing.slice(0, start) + managed + existing.slice(end + projectsEnd.length);
  }
  const SUMMARY_START = "<!-- phren:summary:start -->";
  const SUMMARY_END = "<!-- phren:summary:end -->";

  for (const project of projects) {
    if (project === "global") continue;
    const summaryFile = path.join(phrenPath, project, "summary.md");
    if (!fs.existsSync(summaryFile)) continue;
    const summaryContent = fs.readFileSync(summaryFile, "utf8");
    const projectMemory = path.join(memoryDir, `MEMORY-${project}.md`);

    if (!fs.existsSync(projectMemory)) {
      // Create fresh file with managed summary section and user-editable notes block
      fs.writeFileSync(
        projectMemory,
        `${owner}\n# ${displayName(project)}\n\n${SUMMARY_START}\n${summaryContent.trimEnd()}\n${SUMMARY_END}\n\n## Notes\n<!-- Session findings, patterns, decisions -->\n`,
        { flag: "wx" }
      );
      log(`  created ${projectMemory}`);
    } else {
      // Refresh only the managed summary section; preserve user-editable content outside it
      const existing = fs.readFileSync(projectMemory, "utf8");
      if (!ownsMemory(owner, projectMemory, existing)) {
        // Leave the root pointer table alone too: it would point into another store.
        conflict = true;
        continue;
      }
      const startIdx = existing.indexOf(SUMMARY_START);
      const endIdx = existing.indexOf(SUMMARY_END);
      if (startIdx !== -1 && endIdx !== -1 && endIdx > startIdx) {
        const before = existing.slice(0, startIdx);
        const after = existing.slice(endIdx + SUMMARY_END.length);
        const updated = `${before}${SUMMARY_START}\n${summaryContent.trimEnd()}\n${SUMMARY_END}${after}`;
        if (updated !== existing) {
          writeMemory(projectMemory, updated);
          log(`  refreshed ${projectMemory} (summary section updated)`);
        }
      } else if (startIdx === -1) {
        // Legacy file without managed section: prepend summary block before the first heading or append
        const firstHeading = existing.indexOf("\n## ");
        const insertAt = firstHeading !== -1 ? firstHeading : existing.length;
        const updated =
          existing.slice(0, insertAt) +
          `\n\n${SUMMARY_START}\n${summaryContent.trimEnd()}\n${SUMMARY_END}` +
          existing.slice(insertAt);
        writeMemory(projectMemory, updated);
        log(`  refreshed ${projectMemory} (added managed summary section)`);
      }
    }
  }

  // Incomplete or reversed markers cannot establish ownership: leave them alone.
  if (!conflict && updated !== existing) {
    writeMemory(memoryFile, updated);
    log(`  rebuilt ${memoryFile} (pointer format)`);
  }
}
