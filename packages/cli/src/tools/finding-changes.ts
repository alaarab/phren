import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as path from "path";
import { z } from "zod";
import { FINDINGS_FILENAME } from "../filenames.js";
import { mergeTwoFindings, removeOneFinding, undoFindingChange, type FindingChange, type FindingRef } from "../finding/changes.js";
import { permissionDeniedError } from "../governance/rbac.js";
import type { PhrenResult } from "../phren-core.js";
import { ensureProject } from "../shared/data-utils.js";
import { type McpContext, mcpResponse, resolveStoreForProject } from "./types.js";

function toRef(selector: string): FindingRef {
  const fid = /^fid:([a-z0-9]{8})$/.exec(selector.trim())?.[1];
  return { ...(fid ? { fid } : {}), text: selector };
}

export function register(server: McpServer, ctx: McpContext): void {
  server.registerTool(
    "change_findings",
    {
      title: "◆ phren · merge findings",
      description:
        "Merge two findings into one, or remove one, as a single step that can be undone. The result carries an undo code; " +
        "operation 'undo' with that code puts the original findings back with their ids, dates and citations.",
      inputSchema: z.object({
        project: z.string().describe("Project name, optionally store-qualified."),
        operation: z.enum(["merge", "remove", "undo"]).describe("What to do."),
        findings: z.array(z.string()).max(2).optional().describe("merge: two findings, the first keeps its id. remove: one finding. Each is fid:xxxxxxxx or the whole text."),
        undo: z.string().optional().describe("undo: the code an earlier merge or removal returned in this session."),
      }),
    },
    async ({ project: projectInput, operation, findings = [], undo }) => {
      let phrenPath: string;
      let project: string;
      try {
        ({ phrenPath, project } = resolveStoreForProject(ctx, projectInput));
      } catch (err: unknown) {
        return mcpResponse({ ok: false, error: err instanceof Error ? err.message : String(err) });
      }
      const dir = ensureProject(phrenPath, project);
      if (!dir.ok) return mcpResponse({ ok: false, error: dir.error });
      const denied = permissionDeniedError(phrenPath, "remove_finding", project);
      if (denied) return mcpResponse({ ok: false, error: denied });
      const wanted = operation === "merge" ? 2 : operation === "remove" ? 1 : 0;
      if (findings.length !== wanted) return mcpResponse({ ok: false, error: `${operation} needs ${wanted} finding(s).` });
      if (operation === "undo" && !undo) return mcpResponse({ ok: false, error: "undo needs the code of the change." });
      return ctx.withWriteQueue(async () => {
        const [first, second] = findings.map(toRef);
        const result: PhrenResult<FindingChange | string> = operation === "merge" ? mergeTwoFindings(dir.data, first, second)
          : operation === "remove" ? removeOneFinding(dir.data, first)
            : undoFindingChange(dir.data, undo!);
        if (!result.ok) return mcpResponse({ ok: false, error: result.error, errorCode: result.code });
        ctx.updateFileInIndex(path.join(dir.data, FINDINGS_FILENAME));
        return mcpResponse(typeof result.data === "string"
          ? { ok: true, message: result.data, data: { project } }
          : { ok: true, message: result.data.message, data: { project, undo: result.data.undo } });
      });
    },
  );
}
