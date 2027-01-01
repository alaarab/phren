import type { Json } from "./protocol.js";

/** What Watch (pull-watch.ts) reads of one request, the same for every host. */

/** `repository` is `domain/owner/repo`. `known` is the `updated` of the last look: reviews and
 * comments are not read again while the host says nothing was added. */
export interface WatchRequest { number: number; repository: string; known?: string }
/** A review that asks for something, or a comment. Its text never leaves the host. `own`: by the account
 * this computer is signed in with. `trusted`: by somebody who may write to the repository. */
export interface WatchNews { id: string; kind: "review" | "comment"; author: string; at: string; own: boolean; trusted: boolean; changes?: boolean }
export interface WatchLook {
  state: "open" | "merged" | "closed"; url: string; base: string; headSha: string; updated: string;
  checks: "passing" | "failing" | "pending" | null;
  /** The failing checks by name, and whether any still runs. */
  failed: string[]; running: boolean;
  /** Undefined while the host has not worked it out. */
  conflict?: boolean;
  /** Undefined when nothing was added since `known`. */
  news?: WatchNews[];
}

/** The part of a look every host reads from its check runs the same way. */
export function watchedChecks(runs: readonly Json[]): Pick<WatchLook, "failed" | "running"> {
  return { failed: [...new Set(runs.filter(run => run.state === "failing").map(run => String(run.name ?? "")).filter(Boolean))].slice(0, 20),
    running: runs.some(run => run.state === "pending") };
}

/** GitHub's mergeStateStatus words, which every provider speaks. */
export function watchedConflict(mergeState: unknown): boolean | undefined {
  return mergeState === "DIRTY" ? true : typeof mergeState === "string" && mergeState && mergeState !== "UNKNOWN" ? false : undefined;
}
