import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { type McpContext, mcpResponse, resolveStoreForProject } from "./types.js";
import { z } from "zod";
import * as fs from "fs";
import * as path from "path";
import { isValidProjectName, errorMessage, safeProjectPath } from "../utils.js";
import { buildSourceComment } from "../content/citation.js";
import { parseFindingId } from "../content/metadata.js";
import { parseFindingsContent, FINDINGS_FILENAME } from "../data/access.js";
import { debugLog, findArchivedProjectNameCaseInsensitive, findProjectNameCaseInsensitive, normalizeProjectNameForCreate } from "../shared.js";
import { withFileLock } from "../governance/locks.js";
import { logger } from "../logger.js";


const importPayloadSchema = z.object({
  project: z.string(),
  overwrite: z.boolean().optional(),
  summary: z.string().optional(),
  agentsMd: z.string().optional(),
  claudeMd: z.string().optional(),
  findingsRaw: z.string().optional(),
  learnings: z
    .array(
      z.object({
        text: z.string(),
      }).passthrough()
    )
    .optional(),
}).passthrough();

export function register(server: McpServer, ctx: McpContext): void {
  const { phrenPath, withWriteQueue, rebuildIndex } = ctx;

  server.registerTool(
    "export_project",
    {
      title: "◆ phren · export",
      description: "Export a project's data (findings and summary) as portable JSON for sharing or backup. For linked Markdown notes, use the CLI command phren export vault <dir>.",
      inputSchema: z.object({
        project: z.string().describe("Project name to export."),
      }),
    },
    async ({ project: projectInput }) => {
      // Resolve store-qualified project names (e.g. "team-shared/web")
      let resolvedPhrenPath: string;
      let project: string;
      let team: boolean;
      try {
        const resolved = resolveStoreForProject(ctx, projectInput, "read");
        resolvedPhrenPath = resolved.phrenPath;
        project = resolved.project;
        team = resolved.storeRole === "team";
      } catch (err: unknown) {
        return mcpResponse({ ok: false, error: err instanceof Error ? err.message : String(err) });
      }
      if (!isValidProjectName(project)) return mcpResponse({ ok: false, error: `Invalid project name: "${project}"` });
      const projectDir = safeProjectPath(resolvedPhrenPath, project);
      if (!projectDir || !fs.existsSync(projectDir) || !fs.statSync(projectDir).isDirectory()) {
        return mcpResponse({ ok: false, error: `Project "${project}" not found.` });
      }

      const exported: Record<string, unknown> = { project, exportedAt: new Date().toISOString(), version: 1 };

      const summaryPath = safeProjectPath(projectDir, "summary.md");
      if (summaryPath && fs.existsSync(summaryPath)) exported.summary = fs.readFileSync(summaryPath, "utf8");

      const findingsPath = safeProjectPath(projectDir, FINDINGS_FILENAME);
      let raw = findingsPath && fs.existsSync(findingsPath) ? fs.readFileSync(findingsPath, "utf8") : undefined;
      const journal = team && safeProjectPath(projectDir, "journal");
      if (journal && fs.existsSync(journal)) {
        const seen = new Set((raw ?? "").split("\n").map(line => parseFindingId(line) ?? line.trim()));
        for (const file of fs.readdirSync(journal).sort()) {
          const [, date, actor] = /^(\d{4}-\d{2}-\d{2})-(.+)\.md$/.exec(file) ?? [];
          const source = safeProjectPath(journal, file);
          if (!date || !source) continue;
          // Materialization adds this attribution to legacy bullets without a source.
          const attribution = buildSourceComment({ source: "human", actor });
          const entries: string[] = [];
          for (const line of fs.readFileSync(source, "utf8").split("\n")) {
            if (!line.startsWith("- ")) continue;
            const attributed = /<!--\s*source:.*?-->/.test(line) ? line.trimEnd() : `${line.trimEnd()} ${attribution}`;
            const id = parseFindingId(line);
            if (seen.has(id ?? attributed)) continue;
            if (id) seen.add(id);
            entries.push(attributed);
          }
          if (entries.length) raw = `${raw ?? `# ${project} findings`}\n\n## ${date}\n\n${entries.join("\n")}\n`;
        }
      }
      exported.learnings = parseFindingsContent(raw ?? "");
      if (raw !== undefined) exported.findingsRaw = raw;

      const agentsPath = safeProjectPath(projectDir, "AGENTS.md");
      const legacyPath = safeProjectPath(projectDir, "CLAUDE.md");
      const instructionsPath = agentsPath && fs.existsSync(agentsPath) ? agentsPath : legacyPath;
      if (instructionsPath && fs.existsSync(instructionsPath)) {
        const instructions = fs.readFileSync(instructionsPath, "utf8");
        exported.agentsMd = instructions;
        exported.claudeMd = instructions; // Deprecated export alias for older clients.
      }

      // An export is only useful whole, so it is exempt from the response cap.
      return mcpResponse({ ok: true, message: `Exported project "${project}".`, data: exported }, { unbounded: true });
    }
  );

  server.registerTool(
    "import_project",
    {
      title: "◆ phren · import",
      description: "Import project data from a previously exported JSON payload. Creates the project directory if needed.",
      inputSchema: z.object({
        data: z.string().describe("JSON string from a previous export_project call."),
      }),
    },
    async ({ data: rawData }) => {
      return withWriteQueue(async () => {
        let decoded: unknown;
        try {
          decoded = JSON.parse(rawData);
        } catch (err: unknown) {
          logger.debug("data", `import_project jsonParse: ${errorMessage(err)}`);
          return mcpResponse({ ok: false, error: "Invalid JSON input." });
        }

        const parsedResult = importPayloadSchema.safeParse(decoded);
        if (!parsedResult.success) {
          return mcpResponse({ ok: false, error: `Invalid import payload: ${parsedResult.error.issues[0]?.message ?? "schema validation failed"}` });
        }

        const parsed = parsedResult.data;

        // Warn about unknown fields silently discarded by .passthrough()
        const knownTopLevel = new Set(["project", "overwrite", "summary", "agentsMd", "claudeMd", "learnings", "exportedAt", "version", "findingsRaw"]);
        const unknownFields = Object.keys(decoded as Record<string, unknown>).filter(k => !knownTopLevel.has(k));
        if (unknownFields.length > 0) {
          debugLog(`import_project: unknown fields will be ignored: ${unknownFields.join(", ")}`);
        }

        const projectName = normalizeProjectNameForCreate(parsed.project);
        if (!isValidProjectName(projectName)) {
          return mcpResponse({ ok: false, error: `Invalid project name: "${parsed.project}"` });
        }

        const existingProject = findProjectNameCaseInsensitive(phrenPath, projectName);
        if (existingProject && existingProject !== projectName) {
          return mcpResponse({
            ok: false,
            error: `Project "${existingProject}" already exists with different casing. Refusing to import "${projectName}" because it would split the same project on case-sensitive filesystems.`,
          });
        }

        const projectDir = safeProjectPath(phrenPath, projectName);
        if (!projectDir) {
          return mcpResponse({ ok: false, error: `Invalid project name: "${parsed.project}"` });
        }
        const overwrite = parsed.overwrite === true;
        if (fs.existsSync(projectDir) && !overwrite) {
          return mcpResponse({
            ok: false,
            error: `Project "${projectName}" already exists. Re-run with "overwrite": true to replace it.`,
          });
        }

        const store = fs.realpathSync(phrenPath);
        const parent = path.dirname(store);
        const stage = (dir: string) => fs.mkdtempSync(path.join(dir, `.phren-import-${projectName}-`));
        // Prefer private recovery outside the store when atomic renames are possible.
        let stagingRoot: string;
        try {
          stagingRoot = stage(fs.statSync(parent).dev === fs.statSync(store).dev ? parent : store);
        } catch (error) {
          if (!["EACCES", "EPERM", "EROFS"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
          stagingRoot = stage(store);
        }
        const stagedProjectDir = path.join(stagingRoot, projectName);
        const backupDir = path.join(stagingRoot, "previous");
        const replaced = new Map<string, boolean>();
        let createdProject = false;
        const installed = new Map<string, Buffer>();
        const restore = () => {
          try {
            for (const [name, backedUp] of replaced) {
              const destination = path.join(projectDir, name);
              withFileLock(destination, () => {
                const current = fs.lstatSync(destination, { throwIfNoEntry: false });
                if (current) {
                  if (!current.isFile() || !fs.readFileSync(destination).equals(installed.get(name)!)) return;
                  fs.unlinkSync(destination);
                } else if (!fs.existsSync(path.join(stagedProjectDir, name))) {
                  return; // Deleted after installation.
                }
                if (backedUp) fs.renameSync(path.join(backupDir, name), destination);
                installed.delete(name);
              });
            }
            if (createdProject) fs.rmdirSync(projectDir);
            if (![...replaced.keys()].some(name => installed.has(name))) {
              cleanupDir(stagingRoot);
              return "";
            }
          } catch (err) {
            logger.debug("data", `import_project backupRestore: ${errorMessage(err)}`);
          }
          return ` Incomplete rollback. Recovery files retained in ${stagingRoot}.`;
        };
        const imported: string[] = [];

        const cleanupDir = (dir: string) => {
          if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
        };

        const buildFindingsContent = () => {
          if (!parsed.learnings || parsed.learnings.length === 0) return null;
          const date = new Date().toISOString().slice(0, 10);
          const lines = [`# ${projectName} Findings`, "", `## ${date}`, ""];
          for (const item of parsed.learnings) {
            lines.push(`- ${item.text}`);
          }
          lines.push("");
          return lines.join("\n");
        };

        try {
          // Keep recovery out of Git even in stores without a managed ignore file.
          fs.writeFileSync(path.join(stagingRoot, ".gitignore"), "*\n");
          fs.mkdirSync(stagedProjectDir, { recursive: true });

          if (typeof parsed.summary === "string") {
            fs.writeFileSync(path.join(stagedProjectDir, "summary.md"), parsed.summary);
            imported.push("summary.md");
          }

          const instructions = parsed.agentsMd ?? parsed.claudeMd;
          if (typeof instructions === "string") {
            fs.writeFileSync(path.join(stagedProjectDir, "AGENTS.md"), instructions);
            imported.push("AGENTS.md");
          }

          const findingsContent = typeof parsed.findingsRaw === "string" ? parsed.findingsRaw : buildFindingsContent();
          if (typeof findingsContent === "string") {
            fs.writeFileSync(path.join(stagedProjectDir, FINDINGS_FILENAME), findingsContent);
            imported.push(FINDINGS_FILENAME);
          }

          for (const name of imported) installed.set(name, fs.readFileSync(path.join(stagedProjectDir, name)));
          try {
            if (overwrite && fs.existsSync(projectDir)) {
              fs.mkdirSync(backupDir);
              for (const name of imported) {
                const destination = path.join(projectDir, name);
                const exists = fs.lstatSync(destination, { throwIfNoEntry: false });
                if (exists) fs.renameSync(destination, path.join(backupDir, name));
                replaced.set(name, Boolean(exists));
                fs.renameSync(path.join(stagedProjectDir, name), destination);
              }
            } else {
              fs.renameSync(stagedProjectDir, projectDir);
              createdProject = true;
              for (const name of imported) replaced.set(name, false);
            }
          } catch (error) {
            const rollback = restore();
            return mcpResponse({
              ok: false,
              error: (error instanceof Error ? `Failed to finalize import: ${error.message}` : "Failed to finalize import.") + rollback,
              errorCode: "INTERNAL_ERROR",
            });
          }
        } catch (error) {
          cleanupDir(stagingRoot);
          return mcpResponse({
            ok: false,
            error: error instanceof Error ? `Failed to stage import: ${error.message}` : "Failed to stage import.",
            errorCode: "INTERNAL_ERROR",
          });
        }

        // Wrap rebuildIndex in a try/catch so that indexing failures trigger backup restore.
        try {
          await rebuildIndex();
        } catch (indexError) {
          const rollback = restore();
          return mcpResponse({
            ok: false,
            error: (indexError instanceof Error ? `Index rebuild failed after import: ${indexError.message}` : "Index rebuild failed after import.") + rollback,
            errorCode: "INTERNAL_ERROR",
          });
        }

        cleanupDir(stagingRoot);
        return mcpResponse({
          ok: true,
          message: `Imported project "${projectName}": ${imported.join(", ")}`,
          data: { project: projectName, files: imported, overwrite },
        });
      });
    }
  );

  server.registerTool(
    "manage_project",
    {
      title: "◆ phren · manage project",
      description: "Archive or unarchive a project. Archive moves it out of the active index without deleting data (renamed with .archived suffix). Unarchive restores it.",
      inputSchema: z.object({
        project: z.string().describe("Project name."),
        action: z.enum(["archive", "unarchive"]).describe("Action to perform."),
      }),
    },
    async ({ project, action }) => {
      if (!isValidProjectName(project)) return mcpResponse({ ok: false, error: `Invalid project name: "${project}"` });
      const resolved = resolveStoreForProject(ctx, project);
      return withWriteQueue(async () => {
      const activeProject = findProjectNameCaseInsensitive(resolved.phrenPath, project);
      const archivedProject = findArchivedProjectNameCaseInsensitive(resolved.phrenPath, project);

      if (action === "archive") {
        if (!activeProject) {
          return mcpResponse({ ok: false, error: `Project "${project}" not found.` });
        }
        const projectDir = path.join(resolved.phrenPath, activeProject);
        const archiveDir = path.join(resolved.phrenPath, `${activeProject}.archived`);
        if (!fs.existsSync(projectDir)) {
          return mcpResponse({ ok: false, error: `Project "${project}" not found.` });
        }
        if (fs.existsSync(archiveDir)) {
          return mcpResponse({ ok: false, error: `Archive "${project}.archived" already exists. Unarchive or remove it first.` });
        }

        fs.renameSync(projectDir, archiveDir);
        try {
          await rebuildIndex();
        } catch (err: unknown) {
          fs.renameSync(archiveDir, projectDir);
          return mcpResponse({ ok: false, error: `Index rebuild failed after archive rename, rolled back: ${errorMessage(err)}` });
        }
        return mcpResponse({
          ok: true,
          message: `Archived project "${project}". Data preserved at ${archiveDir}.`,
          data: { project, archivePath: archiveDir },
        });
      }

      // unarchive
      if (activeProject) {
        return mcpResponse({ ok: false, error: `Project "${activeProject}" already exists as an active project.` });
      }
      if (!archivedProject) {
        const entries = fs.readdirSync(resolved.phrenPath).filter((e) => e.endsWith(".archived"));
        const available = entries.map((e) => e.replace(/\.archived$/, ""));
        return mcpResponse({ ok: false, error: `No archive found for "${project}".`, data: { availableArchives: available } });
      }
      const projectDir = path.join(resolved.phrenPath, archivedProject);
      const archiveDir = path.join(resolved.phrenPath, `${archivedProject}.archived`);

      fs.renameSync(archiveDir, projectDir);
      try {
        await rebuildIndex();
      } catch (err: unknown) {
        fs.renameSync(projectDir, archiveDir);
        return mcpResponse({ ok: false, error: `Index rebuild failed after unarchive rename, rolled back: ${errorMessage(err)}` });
      }
      return mcpResponse({
        ok: true,
        message: `Unarchived project "${archivedProject}". It is now active again.`,
        data: { project: archivedProject, path: projectDir },
      });
      }); // end withWriteQueue
    }
  );
}
