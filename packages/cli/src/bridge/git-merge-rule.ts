import { realpath } from "node:fs/promises";
import { getProjectRemote, getProjectSourcePath } from "../project-config.js";
import { readAuthority, type ProjectEntry } from "./authority.js";
import { normalizeRemote, remoteIdentity } from "./git.js";
import { detectHost, parseRemoteUrl } from "./git-hosts.js";
import { git } from "./projects.js";
import { phrenStoreRoot } from "./transcripts.js";

/** Only a yes somebody wrote: the action itself, or the entry's default. An
 * entry that is silent about merging is "go" for a conductor's brief, but not here. */
export const writtenMergeVerdict = (entry: ProjectEntry) => entry.actions?.merge ?? entry.default;

async function projectRemote(project: string): Promise<string | null> {
  const source = getProjectSourcePath(phrenStoreRoot(), project);
  if (!source) return null;
  const root = (await git(await realpath(source), "rev-parse", "--show-toplevel")).trim();
  const branch = (await git(root, "branch", "--show-current").catch(() => "")).trim();
  return remoteIdentity(root, await detectHost(root, branch));
}

/** The remote the store names for a project whose folder cannot be read here. */
function namedRemote(project: string): string | null {
  const url = getProjectRemote(phrenStoreRoot(), project), parsed = url ? parseRemoteUrl(url) : null;
  return parsed && normalizeRemote(`${parsed.domain}/${parsed.path}`);
}

/** May the desktop merge in this hosted repository by itself? Yes only when a
 * project of the release rights whose own folder has the same remote says so,
 * and no other project of that repository says otherwise. A project whose folder
 * is not readable here still counts against it by the remote the store names,
 * never for it. Folder names never count, and whatever cannot be read is a no. */
export async function automaticMergeAllowed(remote: unknown): Promise<boolean> {
  if (typeof remote !== "string" || !remote) return false;
  const policy = await readAuthority().catch(() => null);
  const entries = Object.entries(policy?.projects ?? {});
  if (!entries.some(([, entry]) => writtenMergeVerdict(entry) === "go")) return false;
  const verdicts = (await Promise.all(entries.map(async ([project, entry]) => {
    const own = await projectRemote(project).catch(() => null);
    if (own) return own === remote ? [writtenMergeVerdict(entry)] : [];
    return namedRemote(project) === remote && writtenMergeVerdict(entry) !== "go" ? [writtenMergeVerdict(entry)] : [];
  }))).flat();
  return verdicts.length > 0 && verdicts.every(verdict => verdict === "go");
}
