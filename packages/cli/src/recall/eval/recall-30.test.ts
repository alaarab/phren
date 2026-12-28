import { fileURLToPath } from "node:url";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { expect, it, vi } from "vitest";
import { renderHookOutput } from "../../cli/hooks-output.js";
import { createToolGate, type McpProfile, type ToolHandler } from "../../mcp/profile.js";
import { BUILTIN_MODULES } from "../../modules/registry.js";
import { register as registerSearch } from "../../tools/search.js";
import { RECALL_TIERS } from "./cases.js";
import { loadCases, runRecallEval, type RecallRunner } from "./index.js";
import { pipelineRunner } from "./runner.js";

// The original ten questions from each tier, with answers anchored to live findings by eval.test.ts.
const cases = loadCases(fileURLToPath(new URL("../../../fixtures/recall-eval/cases.jsonl", import.meta.url)))
  .filter(c => /^pos-(active|topic|older)-/.test(c.id));

function exposedMemory(profile: McpProfile, { phrenPath, db }: Parameters<RecallRunner>[1]) {
  const tools = new Map<string, ToolHandler>();
  const gate = createToolGate({
    profile, modules: BUILTIN_MODULES,
    register: (name, _config, handler) => tools.set(name, handler),
  });
  registerSearch(gate as unknown as McpServer, {
    phrenPath, profile: "recall", db: () => db,
    rebuildIndex: async () => {}, updateFileInIndex: () => {}, withWriteQueue: async fn => fn(),
  });
  gate.finish();
  const search = tools.get("search_knowledge");
  if (!search) throw new Error(`search_knowledge unavailable in ${profile}`);
  const detail = tools.get("get_memory_detail");
  const admin = tools.get("phren_admin");
  if (!detail && !admin) throw new Error(`No way to expand a result in ${profile}`);
  return {
    search,
    expand: (id: string) => detail ? detail({ id }) : admin!({ action: "get_memory_detail", id }),
  };
}

it("returns the labelled answer in rendered prompt recall and explicit search for 30 fixed questions", async () => {
  for (const tier of RECALL_TIERS) expect(cases.filter(c => c.tier === tier)).toHaveLength(10);
  const misses: Record<string, string[]> = { prompt: [], leanPrompt: [], core: [], lean: [], small: [] };
  const searches: Partial<Record<McpProfile, ToolHandler>> = {};
  vi.stubEnv("PHREN_CLANKER", undefined);
  try {
    await runRecallEval({
      cases,
      runner: async (c, ctx) => {
        const result = await pipelineRunner(c, ctx);
        const hasAnswer = (text: string) => c.relevant.some(r => text.includes(r.match));
        expect(hasAnswer(c.prompt), c.id).toBe(false); // Search may echo the question.
        const prompt = (lean: boolean) => result.abstained ? "" : renderHookOutput(
          result.selectedRows, result.usedTokens, result.intent, null, c.project,
          { indexMs: 0, ...result.stageMs }, result.tokenBudget, ctx.phrenPath, undefined, result.keywords.join(" "), lean,
        ).parts.join("\n");
        if (!hasAnswer(prompt(false))) misses.prompt.push(c.id);
        if (!hasAnswer(prompt(true))) misses.leanPrompt.push(c.id);

        // Ask the question verbatim. No answer terms, finding ids or project hints beyond the case cwd.
        for (const profile of ["core", "lean", "small"] as const) {
          const search = searches[profile] ??= exposedMemory(profile, ctx).search;
          const reply = await search({ query: c.prompt, project: c.project ?? undefined, limit: 3 }) as { content: { text: string }[] };
          if (!reply.content.some(item => hasAnswer(item.text))) misses[profile].push(c.id);
        }
        return result;
      },
    });
  } finally {
    vi.unstubAllEnvs();
  }
  for (const [path, failed] of Object.entries(misses)) {
    console.log(`${path}: ${cases.length - failed.length}/${cases.length} hits`);
  }
  expect(misses).toEqual({ prompt: [], leanPrompt: [], core: [], lean: [], small: [] });
});

// A compact row is a lead. Check the text after opening its id, including
// small's indirect path. Never pick a result by looking at the answer label.
it("finds the same 30 answers by opening the first three compact search rows", async () => {
  const profiles = ["core", "lean", "small"] as const;
  const misses: Record<string, string[]> = { core: [], lean: [], small: [] };
  const memory: Partial<Record<McpProfile, ReturnType<typeof exposedMemory>>> = {};
  const data = (reply: unknown) => JSON.parse((reply as { content: { text: string }[] }).content[0].text).data;
  vi.stubEnv("PHREN_CLANKER", "on");
  try {
    await runRecallEval({
      cases,
      runner: async (c, ctx) => {
        for (const profile of profiles) {
          const { search, expand } = memory[profile] ??= exposedMemory(profile, ctx);
          const result = data(await search({ query: c.prompt, project: c.project ?? undefined, limit: 3 }));
          const ids: string[] = result.ids.slice(0, 3);
          const pages = await Promise.all(ids.map(async id => data(await expand(id)).content as string));
          if (!pages.some(page => c.relevant.some(r => page.includes(r.match)))) misses[profile].push(c.id);
        }
        return pipelineRunner(c, ctx);
      },
    });
  } finally {
    vi.unstubAllEnvs();
  }
  for (const [profile, failed] of Object.entries(misses)) {
    console.log(`Compact ${profile}: ${cases.length - failed.length}/${cases.length} hits`);
  }
  expect(misses).toEqual({ core: [], lean: [], small: [] });
});
