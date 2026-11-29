import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { type McpContext, mcpResponse, resolveStoreForProject } from "./types.js";
import { z } from "zod";
import * as fs from "fs";
import * as path from "path";
import { runtimeDir } from "../shared.js";
import {
  recordFeedback,
  flushEntryScores,
} from "../shared/governance.js";
import { upsertCanonical } from "../shared/content.js";
import { removeTruth } from "../content/truths.js";
import { isValidProjectName } from "../utils.js";
import { storeAwareProjectPath } from "../store-routing.js";

/** truths.md path via the same store-aware routing upsertCanonical writes with. */
function truthsFilePath(phrenPath: string, project: string): string {
  return storeAwareProjectPath(phrenPath, project, "truths.md")
    ?? path.join(phrenPath, project, "truths.md");
}



export function register(server: McpServer, ctx: McpContext): void {
  const { withWriteQueue, updateFileInIndex } = ctx;

  function changeTruth(change: typeof upsertCanonical, projectInput: string, memory: string) {
    let resolved: ReturnType<typeof resolveStoreForProject>;
    try {
      resolved = resolveStoreForProject(ctx, projectInput);
    } catch (err: unknown) {
      return mcpResponse({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
    const { phrenPath, project } = resolved;
    return withWriteQueue(async () => {
      const result = change(phrenPath, project, memory);
      if (!result.ok) return mcpResponse({ ok: false, error: result.error });
      updateFileInIndex(truthsFilePath(phrenPath, project));
      return mcpResponse({ ok: true, message: result.data, data: { project, memory } });
    });
  }

  server.registerTool(
    "pin_memory",
    {
      title: "◆ phren · pin memory",
      description:
        "Pin a permanent truth only at the owner's explicit request; otherwise use add_finding. " +
        "Truths are always injected and never decay. Save decisions, current policies, and workarounds as findings.",
      inputSchema: z.object({
        project: z.string().describe("Project name."),
        memory: z.string().describe("Standing rule the owner explicitly asked to remember permanently. Use add_finding for other knowledge."),
        ownerRequested: z.literal(true).describe("Confirm that the owner explicitly asked to pin this permanently or stated it as a standing rule."),
      }),
    },
    async ({ project, memory }) => changeTruth(upsertCanonical, project, memory),
  );

  server.registerTool(
    "unpin_memory",
    {
      title: "◆ phren · unpin memory",
      description: "Remove a truth by exact text. To demote a truth, save it with add_finding before unpinning it.",
      inputSchema: z.object({
        project: z.string().describe("Project name."),
        memory: z.string().describe("Exact truth text. The leading bullet and added date shown by get_truths are accepted."),
      }),
    },
    async ({ project, memory }) => changeTruth(removeTruth, project, memory),
  );

  server.registerTool(
    "get_truths",
    {
      title: "◆ phren · truths",
      description:
        "Read all pinned truths for a project. Truths are high-confidence entries in truths.md that never decay.",
      inputSchema: z.object({
        project: z.string().describe("Project name."),
      }),
    },
    async ({ project: projectInput }) => {
      let phrenPath: string;
      let project: string;
      try {
        const resolved = resolveStoreForProject(ctx, projectInput, "read");
        phrenPath = resolved.phrenPath;
        project = resolved.project;
      } catch (err: unknown) {
        return mcpResponse({ ok: false, error: err instanceof Error ? err.message : String(err) });
      }
      if (!isValidProjectName(project)) return mcpResponse({ ok: false, error: `Invalid project name: "${project}"` });
      const truthsPath = truthsFilePath(phrenPath, project);
      if (!fs.existsSync(truthsPath)) {
        return mcpResponse({ ok: true, message: `No truths pinned for "${project}" yet.`, data: { project, truths: [], count: 0 } });
      }
      const content = fs.readFileSync(truthsPath, "utf8");
      const truths = content.split("\n")
        .filter((line) => line.startsWith("- "))
        .map((line) => line.slice(2).trim());
      return mcpResponse({
        ok: true,
        message: truths.length > 0
          ? `${truths.length} truth(s) pinned for "${project}".`
          : `No truths pinned for "${project}" yet.`,
        data: { project, truths, count: truths.length },
      });
    }
  );

  server.registerTool(
    "memory_feedback",
    {
      title: "◆ phren · feedback",
      description:
        "Record feedback on whether an injected memory was helpful or noisy/regressive. " +
        "The key is printed in <phren-context> snippet headers as `fb:<project>/<file>:<digest>` — pass that token (with or without the `fb:` prefix). " +
        "Feedback adjusts that memory's ranking weight in future injections.",
      inputSchema: z.object({
        key: z.string().describe("Feedback key from an injected snippet header, e.g. `fb:myproj/FINDINGS.md:a1b2c3d4e5f6` or `myproj/FINDINGS.md:a1b2c3d4e5f6`."),
        feedback: z.enum(["helpful", "reprompt", "regression"]).describe("Feedback type."),
      }),
    },
    async ({ key, feedback }) => {
      const phrenPath = ctx.phrenPath;
      return withWriteQueue(async () => {
        recordFeedback(phrenPath, key, feedback, undefined, "explicit");
        flushEntryScores(phrenPath);

        const feedbackWeights: Record<string, number> = {
          helpful: 1.0,
          reprompt: -0.5,
          regression: -1.0,
        };
        const weight = feedbackWeights[feedback] ?? 0;
        // Write feedback audit to a dedicated file — NOT to scores.jsonl, which uses a
        // different schema ({key, delta, at}) and would crash readScoreJournal if polluted.
        const auditFile = path.join(runtimeDir(phrenPath), "feedback-audit.jsonl");
        fs.mkdirSync(path.dirname(auditFile), { recursive: true });
        const entry = { key, feedback, weight, timestamp: new Date().toISOString() };
        fs.appendFileSync(auditFile, JSON.stringify(entry) + "\n");

        return mcpResponse({ ok: true, message: `Recorded feedback ${feedback} for ${key} (weight: ${weight})`, data: { key, feedback, weight } });
      });
    }
  );
}
