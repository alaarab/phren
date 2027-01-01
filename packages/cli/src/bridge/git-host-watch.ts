import type { Json } from "./protocol.js";

/** What Watch (pull-watch.ts) reads of one request, the same for every host. */

/** `repository` is `domain/owner/repo`. `known` is the `updated` of the last look: reviews and
 * comments are not read again while the host says nothing was added. `seen` is the news
 * known already, as the newest time and the ids at that time; without it nobody's rights are asked. */
export interface WatchSeen { at: string; ids: readonly string[] }
export interface WatchRequest { number: number; repository: string; known?: string; seen?: WatchSeen }
/** A review that asks for something, or a comment. Its text never leaves the host. `own`: by the account
 * this computer is signed in with. `trusted`: the host itself says its author may write to the repository now. */
export interface WatchNews { id: string; kind: "review" | "comment"; author: string; at: string; own: boolean; trusted: boolean; changes?: boolean }
export interface WatchLook {
  state: "open" | "merged" | "closed"; url: string; base: string; headSha: string; updated: string;
  checks: "passing" | "failing" | "pending" | null;
  /** The failing checks by name, and whether any still runs. */
  failed: string[]; running: boolean;
  /** The branch lives in another repository, or the host does not say where: its author names the checks. */
  fork: boolean;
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

export const isNew = (item: WatchNews, seen: WatchSeen): boolean => item.at > seen.at || (item.at === seen.at && !seen.ids.includes(item.id));

/** Fills in `trusted` for what is not in `seen`, asking about each author once. `mayWrite` throws when
 * the host gave no answer, so that the look is made again instead of the words being lost. */
export async function trustNews(news: WatchNews[], seen: WatchSeen | undefined, mayWrite: (author: string) => Promise<boolean>): Promise<WatchNews[]> {
  if (!seen) return news;
  const fresh = news.filter(item => item.trusted && isNew(item, seen));
  const answers = new Map<string, boolean>();
  for (const author of new Set(fresh.map(item => item.author))) answers.set(author, !!author && await mayWrite(author));
  return news.map(item => ({ ...item, trusted: item.trusted && isNew(item, seen) && answers.get(item.author) === true }));
}

/** GitHub's mergeStateStatus words, which every provider speaks. */
export function watchedConflict(mergeState: unknown): boolean | undefined {
  return mergeState === "DIRTY" ? true : typeof mergeState === "string" && mergeState && mergeState !== "UNKNOWN" ? false : undefined;
}
