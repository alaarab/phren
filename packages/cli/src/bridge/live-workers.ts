import { z } from "zod";
import type { ChildAgentRelation } from "./transcripts.js";

/** A worker opens through the lead's target and this child id. No pane,
 * transcript path or synthetic thread id is exposed for a headless job. */
export const liveWorker = z.object({
  id: z.string().regex(/^[a-f0-9]{32}$/),
  label: z.string().min(1).max(200),
  provider: z.enum(["codex", "claude", "opencode"]).optional(),
  model: z.string().min(1).max(200).optional(),
  state: z.enum(["queued", "running", "done", "failed", "orphan"]),
  position: z.number().int().positive().optional(),
  starting: z.literal(true).optional(),
  session: z.string().uuid().optional(),
  resumable: z.boolean(),
});

export type LiveWorker = z.infer<typeof liveWorker>;

export function liveWorkers(tree: ChildAgentRelation[]): LiveWorker[] {
  return tree.flatMap((child): LiveWorker[] => {
    if (!child.fanout && !child.queued && !child.starting) return [];
    const state = child.queued ? "queued" : child.state === "completed" ? "done"
      : child.state === "gone" || child.state === "unavailable" ? "orphan" : child.state;
    const session = child.provider === "codex" && child.fanout?.resumable ? child.session : undefined;
    return [{
      id: child.id, label: child.path, state, resumable: child.fanout?.resumable ?? false,
      ...(child.provider === "codex" || child.provider === "claude" || child.provider === "opencode" ? { provider: child.provider } : {}),
      ...(child.model ? { model: child.model } : {}),
      ...(child.position ? { position: child.position } : {}),
      ...(child.starting ? { starting: true } : {}),
      ...(session ? { session } : {}),
    }];
  });
}

export function workingCount(rows: { status?: string; workers?: LiveWorker[] }[]): number {
  return rows.reduce((total, row) => total + Number(row.status === "working")
    + (row.workers?.filter(worker => worker.state === "running").length ?? 0), 0);
}
