import type { Json } from "./protocol.js";

/** What reviewing a request (request-review.ts) reads and sends, the same for every host. */

export type ReviewVerdict = "comment" | "approve" | "changes";
/** A file of the request as its host shows it. `patch` is the hunks alone; absent for a binary file or one too large. */
export interface ReviewFile { path: string; oldPath?: string; status: "A" | "D" | "M" | "R"; additions: number; deletions: number; patch?: string }
/** A comment that stands on a line already. `line` is null once its line is gone. */
export interface ReviewRemark { id: string; author: string; own: boolean; at: string; body: string; path: string; side: "old" | "new"; line: number | null }
/** What the signed-in account said to the whole request, with its verdict where it gave one. */
export interface ReviewSaid { id: string; body: string; verdict?: ReviewVerdict; headSha?: string }
export interface ReviewLook {
  number: number; title: string; url: string; author: string; head: string; base: string;
  state: "open" | "merged" | "closed"; headSha: string;
  /** The name of the account that would send the review. */
  account: string;
  /** By that account: it may comment, and nothing else. */
  own: boolean;
  files: ReviewFile[]; truncated: boolean;
  remarks: ReviewRemark[]; said: ReviewSaid[];
  /** The verdict of the signed-in account that stands for this commit. */
  standing?: "approve" | "changes";
  /** The host takes no request for changes without a sentence. */
  changesNeedWords?: boolean;
  /** The saved account it was read with. It is sent with the same one. */
  ref?: string;
  /** What the provider needs again to send (GitLab's and gitboy's base commits). */
  anchor?: Json;
}
export interface ReviewRequest { number: number; repository: string }
export interface ReviewNote { id: string; path: string; oldPath?: string; side: "old" | "new"; line: number; body: string;
  /** The same line on the other side, when it did not change: GitLab names both. */
  otherLine?: number }
/** What is still to be sent. `body` and `verdict` are left out when they were sent already. */
export interface ReviewParts { notes: ReviewNote[]; body?: string; verdict?: ReviewVerdict }

export interface PatchLine { side: "old" | "new"; line: number; text: string; other?: number }
/** The lines a comment can stand on. An unchanged line counts as the new side's. */
export function patchLines(patch: string): PatchLine[] {
  const found: PatchLine[] = [];
  let before = 0, after = 0, oldLeft = 0, newLeft = 0;
  for (const row of patch.split("\n")) {
    const hunk = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(row);
    if (hunk && !oldLeft && !newLeft) { before = Number(hunk[1]); oldLeft = Number(hunk[2] ?? 1); after = Number(hunk[3]); newLeft = Number(hunk[4] ?? 1); continue; }
    const text = row.slice(1);
    if (row[0] === "+" && newLeft) { found.push({ side: "new", line: after++, text }); newLeft--; }
    else if (row[0] === "-" && oldLeft) { found.push({ side: "old", line: before++, text }); oldLeft--; }
    else if (oldLeft && newLeft && row[0] !== "\\") { found.push({ side: "new", line: after++, text, other: before++ }); oldLeft--; newLeft--; }
  }
  return found;
}
