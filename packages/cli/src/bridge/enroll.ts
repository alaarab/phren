import { nonInteractiveGitEnv } from "../utils-helpers.js";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { realpathSync } from "node:fs";
import { readdir, readFile, stat, mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { BridgeError, type Json } from "./protocol.js";
import { herdrRoot } from "./herdr.js";
import { phrenStoreRoot } from "./transcripts.js";
import { addProjectFromPath } from "../core/project.js";
import { getProjectOwnershipDefault, readProjectConfig } from "../project-config.js";
import { projectPlace } from "../store-routing.js";
import { projectSlugFromPath } from "../phren-paths.js";
import { getStoreProjectDirs, resolveAllStores } from "../store-registry.js";
import { runBestEffortGit } from "../cli/session-git.js";
import { mergeStoreUpstream, stageStoreWrites, type RunStoreGit } from "../sync/store-merge.js";
import { countGit } from "./metrics.js";
import { resolveCodeStore } from "./code-routes.js";
import { isValidProjectName } from "../utils-paths.js";
import { storeCommitMessage } from "../machine-identity.js";

/**
 * "Add project" from the phone: the repositories on this computer that phren
 * does not track yet, and enrolling one — an existing checkout, or a fresh
 * clone — the way `phren add` would from its folder. The store is committed
 * and pushed afterwards when it has a remote, since the phone reads the store
 * through GitHub and would otherwise never see the new project.
 */
export interface RepoCandidate { directory: string; name: string; source: "activity" | "herdr" | "search"; registered: boolean; lastSeen?: string;
  /** The project it belongs to, in any store of this computer. */ project?: string;
  /** Exact session folders may belong to packages below the Git root. */ sessionProjects?: Record<string, string>;
  /** A worktree of a checkout, not the checkout itself. */ worktree?: true }

const exec = promisify(execFile);
const runEnrollStoreGit: RunStoreGit = async (cwd, args) => {
  const result = await runBestEffortGit(args, cwd);
  return { ok: result.ok, output: result.output ?? "", error: result.error };
};
const SEARCH_ROOTS = ["Sites", "Projects", "projects", "Code", "code", "dev", "src", "repos", "workspace"];
/** GitHub-style URLs only: https, or the ssh shorthand. No local paths, no
 * `ext::` or other transports git would happily run. */
const CLONE_URL = /^(?:https:\/\/[a-z0-9.-]+\/[\w.-]+\/[\w.-]+?|git@[a-z0-9.-]+:[\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/i;

function repoName(url: string): string {
  const last = url.replace(/\/+$/, "").split(/[/:]/).pop() ?? "";
  return last.replace(/\.git$/i, "");
}

async function repositoryKind(directory: string): Promise<"checkout" | "worktree" | undefined> {
  // `.git` is a folder for a checkout and a file for a worktree.
  try { return (await stat(path.join(directory, ".git"))).isDirectory() ? "checkout" : "worktree"; } catch { return undefined; }
}

/** Every store project's registered source folder (real path) with its project,
 * and the names themselves, so a candidate can be marked as already tracked.
 * The main store's come first: it wins a folder two stores name. */
async function registeredSources(env: NodeJS.ProcessEnv): Promise<{ paths: Map<string, string>; names: Set<string> }> {
  const store = phrenStoreRoot(env);
  const paths = new Map<string, string>(), names = new Set<string>();
  const add = (root: string, project: string) => {
    names.add(project);
    const source = readProjectConfig(root, project).sourcePath;
    if (typeof source !== "string" || !source) return;
    try { const dir = realpathSync.native(path.resolve(source)); if (!paths.has(dir)) paths.set(dir, project); } catch { /* not on this computer */ }
  };
  let entries: string[] = [];
  try { entries = (await readdir(store, { withFileTypes: true })).filter(e => e.isDirectory() && !e.name.startsWith(".")).map(e => e.name); } catch { return { paths, names }; }
  for (const project of entries) add(store, project);
  try {
    for (const other of resolveAllStores(store, { migrateAttachments: false })) {
      if (other.role === "primary" || other.available === false) continue;
      for (const dir of getStoreProjectDirs(other)) add(other.path, path.basename(dir));
    }
  } catch { /* the main store's projects still count */ }
  return { paths, names };
}

/** Git checkouts on this computer, newest activity first, then Herdr's
 * saved workspaces, then one level under the usual project roots. */
export async function candidateRepos(activity: Json[], env: NodeJS.ProcessEnv = process.env): Promise<RepoCandidate[]> {
  const registered = await registeredSources(env);
  const found: RepoCandidate[] = [];
  const seen = new Set<string>();
  const offer = async (directory: string, source: RepoCandidate["source"], lastSeen?: string) => {
    let dir = path.resolve(directory);
    try { if (!(await stat(dir)).isDirectory()) return; dir = realpathSync.native(dir); } catch { return; }
    if (seen.has(dir)) return;
    const kind = await repositoryKind(dir);
    if (!kind) return;
    seen.add(dir);
    const name = projectSlugFromPath(dir);
    const project = registered.paths.get(dir) ?? (registered.names.has(name) ? name : undefined);
    found.push({ directory: dir, name, source, registered: !!project, ...(lastSeen ? { lastSeen } : {}), ...(project ? { project } : {}), ...(kind === "worktree" ? { worktree: true as const } : {}) });
  };
  // Where sessions ran: walk up to the repository root so a subfolder session
  // still offers the checkout itself.
  const toplevel = async (directory: string) => {
    // A session folder may be gone (a worktree, a temp checkout); its nearest
    // surviving parent still says which repository it was in.
    let existing = directory;
    while (!(await stat(existing).catch(() => undefined))) {
      const parent = path.dirname(existing); if (parent === existing) return undefined;
      existing = parent;
    }
    try {
      countGit("enroll");
      const root = (await exec("git", ["-C", existing, "rev-parse", "--show-toplevel"], { env: nonInteractiveGitEnv(), timeout: 5_000 })).stdout.trim();
      // Spelled as the candidates are: git on Windows answers with forward slashes.
      return root ? realpathSync.native(root) : undefined;
    } catch { return undefined; }
  };
  // The journal repeats a few folders hundreds of times: one git call each.
  const roots = new Map<string, Promise<string | undefined>>();
  const rootOf = (directory: string) => {
    let root = roots.get(directory);
    if (!root) { root = toplevel(directory); roots.set(directory, root); }
    return root;
  };
  const activityDirectory = (event: Json) =>
    typeof event.directory === "string" && path.isAbsolute(event.directory) ? event.directory : undefined;
  // Look the folders up eight at a time: a folder where git stalls (macOS can
  // hold ~/Downloads from a background process) costs its 5 s timeout once.
  const pending = [...new Set(activity.map(activityDirectory).filter((d): d is string => !!d))];
  await Promise.all(Array.from({ length: Math.min(8, pending.length) }, async () => {
    for (let directory = pending.shift(); directory !== undefined; directory = pending.shift()) await rootOf(directory);
  }));
  for (const event of [...activity].reverse()) {
    const directory = activityDirectory(event);
    if (!directory) continue;
    const root = await rootOf(directory);
    if (root) await offer(root, "activity", typeof event.at === "string" ? event.at : undefined);
  }
  try {
    const session = JSON.parse(await readFile(path.join(herdrRoot(), "session.json"), "utf8"));
    for (const match of JSON.stringify(session).matchAll(/"cwd":\s*"((?:\\.|[^"\\])*)"/g)) {
      const directory = JSON.parse(`"${match[1]}"`) as string;
      if (!path.isAbsolute(directory)) continue;
      const root = await rootOf(directory);
      if (root) await offer(root, "herdr");
    }
  } catch { /* no saved session */ }
  const home = homedir();
  for (const root of [...(env.PROJECTS_DIR ? [env.PROJECTS_DIR] : []), ...SEARCH_ROOTS.map(r => path.join(home, r))]) {
    let children: string[] = [];
    try { children = (await readdir(root, { withFileTypes: true })).filter(e => e.isDirectory() && !e.name.startsWith(".")).map(e => path.join(root, e.name)); } catch { continue; }
    for (const child of children.slice(0, 200)) await offer(child, "search");
  }
  const repos = found.slice(0, 64);
  const byRoot = new Map(repos.map(repo => [repo.directory, repo]));
  const store = phrenStoreRoot(env);
  for (const [cwd, pendingRoot] of roots) {
    const root = await pendingRoot;
    const repo = root && byRoot.get(root);
    if (!repo) continue;
    try {
      const { project, ambiguity } = projectPlace(store, { cwd, pin: null });
      if (project && !ambiguity) (repo.sessionProjects ??= {})[cwd] = path.basename(project);
    } catch { /* Leave an uncertain session unmatched. */ }
  }
  return repos;
}

/** The folder new clones land in: `$PROJECTS_DIR`, else the first of the
 * usual roots that exists, else `~/Projects` (created). */
async function cloneRoot(env: NodeJS.ProcessEnv): Promise<string> {
  const home = homedir();
  for (const root of [...(env.PROJECTS_DIR ? [env.PROJECTS_DIR] : []), ...SEARCH_ROOTS.filter(r => r !== "Sites").map(r => path.join(home, r))]) {
    try { if ((await stat(root)).isDirectory()) return root; } catch { /* next */ }
  }
  const fallback = path.join(home, "Projects");
  await mkdir(fallback, { recursive: true });
  return fallback;
}

export interface EnrollInput { directory?: string; cloneUrl?: string; project?: string; store?: string }
export interface Enrolled { ok: true; project: string; directory: string; cloned: boolean; store: "pushed" | "committed" | "unchanged" | "error"; storeDetail?: string; target?: { project: string; store: string } }

/** Commit the store and push it when a remote exists, so the phone can pull
 * the new project. Best effort: enrollment already succeeded. */
async function publishStore(store: string, project: string): Promise<Pick<Enrolled, "store" | "storeDetail">> {
  const status = await runBestEffortGit(["status", "--porcelain"], store);
  if (!status.ok) return { store: "error", storeDetail: status.error };
  if (!status.output) return { store: "unchanged" };
  const add = await stageStoreWrites(store, runEnrollStoreGit);
  const commit = add.ok ? await runBestEffortGit(["commit", "-m", storeCommitMessage(`Add project ${project} from iPhone`)], store) : add;
  if (!commit.ok) return { store: "error", storeDetail: commit.error };
  const remotes = await runBestEffortGit(["remote"], store);
  if (!remotes.ok || !remotes.output) return { store: "committed", storeDetail: "no remote configured" };
  const pull = await mergeStoreUpstream(store, { git: runEnrollStoreGit, commitLocalWrites: false });
  if (pull.status !== "updated" && pull.status !== "unchanged") return { store: "committed", storeDetail: pull.detail };
  const push = await runBestEffortGit(["push"], store);
  return push.ok ? { store: "pushed" } : { store: "committed", storeDetail: push.error };
}

export async function enrollProject(input: EnrollInput, env: NodeJS.ProcessEnv = process.env): Promise<Enrolled> {
  if (input.project !== undefined && (!isValidProjectName(input.project) || input.project === "global")) {
    throw new BridgeError(400, "Choose a valid target project name.");
  }
  const baseStore = phrenStoreRoot(env);
  const store = await resolveCodeStore(baseStore, input.store, true);
  try { if (!(await stat(path.join(baseStore, ".config"))).isDirectory()) throw new Error(); } catch { throw new BridgeError(409, "phren is not set up on this computer. Run phren init there."); }
  let directory: string;
  let cloned = false;
  if (typeof input.cloneUrl === "string" && input.cloneUrl) {
    const url = input.cloneUrl.trim();
    if (url.length > 512 || !CLONE_URL.test(url)) throw new BridgeError(400, "Enter a GitHub repository URL (https://github.com/owner/repo).");
    const name = repoName(url);
    if (!name || name === "." || name === "..") throw new BridgeError(400, "That URL has no repository name.");
    directory = path.join(await cloneRoot(env), name);
    try { await stat(directory); throw new BridgeError(409, `${directory} already exists on this computer. Add that folder instead.`); }
    catch (error) { if (error instanceof BridgeError) throw error; }
    try {
      countGit("enroll");
      await exec("git", ["clone", "--", url, directory], { timeout: 180_000, maxBuffer: 4_194_304, env: nonInteractiveGitEnv(env) });
    } catch (error) {
      const detail = error instanceof Error && "stderr" in error ? String((error as { stderr?: string }).stderr ?? "").trim().split("\n").pop() : undefined;
      throw new BridgeError(502, `git clone failed${detail ? `: ${detail}` : ""}.`);
    }
    cloned = true;
  } else if (typeof input.directory === "string" && input.directory) {
    const raw = input.directory;
    if (raw.length > 4096 || raw.includes("\0") || !path.isAbsolute(raw)) throw new BridgeError(400, "Enter the full folder path on this computer.");
    try { directory = realpathSync.native(raw); if (!(await stat(directory)).isDirectory()) throw new Error(); } catch { throw new BridgeError(404, "That folder is not on this computer."); }
  } else throw new BridgeError(400, "Choose a folder or a repository URL.");

  const added = addProjectFromPath(baseStore, directory, env.PHREN_PROFILE || undefined, getProjectOwnershipDefault(store), { writeToPath: store, projectName: input.project });
  if (!added.ok) throw new BridgeError(409, added.error);
  return { ok: true, project: added.data.project, directory, cloned, ...(input.project && input.store ? { target: { project: added.data.project, store: input.store } } : {}), ...(await publishStore(store, added.data.project)) };
}
