import { z } from "zod";
import { getProjectSourcePath } from "../project-config.js";
import { resolveProject } from "../store-routing.js";
import { isValidProjectName } from "../utils.js";
import type { Asker } from "./git-account-change.js";
import { gitHostToken } from "./git-publish.js";
import { requireGitCheckout } from "./git-write-policy.js";
import { gitPulls } from "./git.js";
import type { GitHost } from "./git-hosts.js";
import type { RequestReviews } from "./request-review.js";
import { locateProject } from "./locate.js";
import { gitRoot } from "./projects.js";
import { BridgeError, type Json } from "./protocol.js";

/** Project git reads and token Connect share the same checkout lookup.
 *  `GET /v1/projects/:project/git`: the project's host, branch and open pull
 *  requests with their checks, read from its checkout on this computer, so the
 *  desktop's Projects page needs no session running there. */
export const PROJECT_GIT_ROUTE = /^\/v1\/projects\/([^/]+)\/git(?:\/(host-token|review))?$/;

/** The recorded source folder for this computer wins; otherwise the folders
 *  `/v1/projects/locate` offers, newest session first. */
async function projectCheckout(base: string, rawProject: string, activity: Json[]): Promise<{ project: string; directory: string }> {
  let project: string;
  try { project = decodeURIComponent(rawProject); } catch { throw new BridgeError(400, "Invalid project name."); }
  if (!isValidProjectName(project)) throw new BridgeError(400, "Invalid project name.");
  const folders: string[] = [];
  try {
    const source = getProjectSourcePath(resolveProject(base, project).store.path, project);
    if (source) folders.push(source);
  } catch { /* not in the store: located folders only */ }
  for (const candidate of await locateProject(project, activity)) folders.push(candidate.directory);
  for (const folder of folders) {
    const root = await gitRoot(folder).catch(() => undefined);
    if (root) return { project, directory: root };
  }
  throw new BridgeError(404, "No checkout of this project on this computer.", { code: "no-checkout" });
}

export async function projectGit(base: string, rawProject: string, activity: Json[], reviews?: RequestReviews): Promise<Json> {
  const checkout = await projectCheckout(base, rawProject, activity), list = await gitPulls(checkout.directory);
  // Comments that wait to be sent, per request. A file that cannot be read says so when a review is opened.
  const waiting = reviews && typeof list.remote === "string" ? await reviews.waiting(list.remote).catch(() => ({})) : undefined;
  return { ...checkout, ...list, ...(waiting ? { reviews: waiting } : {}) };
}

const reviewPlace = z.object({ number: z.coerce.number().int().positive(), expectedRemote: z.string().min(1).max(1024) });
/** `GET`/`POST /v1/projects/:project/git/review`: one request of the project for a person to review, the draft that
 * waits here, and its sending. The repository is the one the person's list named, or nothing happens. */
export async function projectReview(base: string, rawProject: string, activity: Json[], reviews: RequestReviews, asked: Json, write: boolean, signed = false): Promise<Json> {
  const { number, expectedRemote } = reviewPlace.parse(asked), checkout = await projectCheckout(base, rawProject, activity), list = await gitPulls(checkout.directory);
  if (list.remote !== expectedRemote) throw new BridgeError(409, "This project's repository changed. Refresh and try again.", { code: "git-remote-changed" });
  const place = { root: checkout.directory, host: list.host as GitHost, remote: expectedRemote, number };
  if (!write) return reviews.open(place);
  if (asked.action === "save") return reviews.save(place, asked.draft);
  if (asked.action === "discard") return reviews.discard(place);
  if (asked.action === "send") return reviews.send(place, { rev: asked.rev, headSha: asked.headSha, ...(asked.press === undefined ? {} : { press: asked.press }), ...(asked.resume === undefined ? {} : { resume: asked.resume }) }, signed);
  if (asked.action === "cancel") return reviews.cancel(place);
  throw new BridgeError(400, "A review is saved, discarded, sent or taken back.");
}

/** No pull-list read here: resolve locally before passing a token to the host. */
export async function projectHostToken(base: string, rawProject: string, activity: Json[], data: unknown, by: Asker): Promise<Json> {
  const request = z.object({ expectedAccount: z.string().optional(), token: z.string().max(4096), expectedHost: z.string().trim().min(1).max(253), expectedRepository: z.string() }).parse(data);
  const checkout = await projectCheckout(base, rawProject, activity);
  return gitHostToken(requireGitCheckout(checkout.directory, request.expectedRepository), request, by);
}
