import path from "node:path";
import { parseRemoteUrl } from "../bridge/git-remote-url.js";
import { git, gitRoot } from "../bridge/projects.js";
import { findNearestPhrenPath, findPhrenPath, projectSlugFromPath, readRootManifest } from "../phren-paths.js";
import { getProjectSourcePath, isGitRepository, projectCheckoutCandidates, readProjectConfig } from "../project-config.js";
import { parseStoreQualified, resolveProject } from "../store-routing.js";
import { isValidProjectName } from "../utils-paths.js";
import { ForgeError } from "./errors.js";
import type { ForgeKind, RepoRef } from "./issues.js";

const NAME = /^(?!\.{1,2}$)[\w.-]+$/;
const DOMAIN = /^[a-z\d](?:[a-z\d-]*[a-z\d])?(?:\.[a-z\d](?:[a-z\d-]*[a-z\d])?)+$/;

export function parseRepo(text: string, defaultDomain = "github.com"): RepoRef {
  const input = text.trim();
  const remote = parseRemoteUrl(input);
  const parts = (remote?.path ?? input.replace(/\/+$/, "")).split("/");
  const domain = remote?.domain ?? (isShorthand(input) ? defaultDomain.trim().toLowerCase() : parts.shift()?.toLowerCase());
  // The repository component of a full issue URL is useful to all callers.
  if (remote && parts.length === 4 && parts[2] === "issues" && /^[1-9]\d*$/.test(parts[3])) parts.length = 2;
  if (remote && parts.at(-3) === "-" && parts.at(-2) === "issues" && /^[1-9]\d*$/.test(parts.at(-1)!)) parts.splice(-3);
  if (parts.length) parts[parts.length - 1] = parts.at(-1)!.replace(/\.git$/i, "");
  if (!domain || !DOMAIN.test(domain) || parts.length < 2 || !parts.every(part => NAME.test(part))
    || (parts.length > 2 && (domain === "github.com" || domain.startsWith("gitboy.")))) {
    throw new ForgeError("invalid", "Use owner/name, domain/owner/name or a repository URL.");
  }
  return [domain, ...parts].join("/");
}

export function isShorthand(text: string): boolean {
  const parts = text.trim().replace(/\/+$/, "").split("/");
  return parts.length >= 2 && parts.every(part => NAME.test(part))
    && (parts.length === 2 || !DOMAIN.test(parts[0].toLowerCase()));
}

/** Apply the project's forge domain to a bare owner/name. Explicit domains take precedence. */
export async function parseRepoForProject(text: string, project?: string, store?: string): Promise<RepoRef> {
  const repo = project && isShorthand(text) ? await repoForProject(project, store) : undefined;
  return parseRepo(text, repo?.split("/")[0]);
}

export function forgeKind(domain: string): ForgeKind {
  if (domain === "github.com") return "github";
  if (domain.startsWith("gitboy.")) return "gitboy";
  if (domain.startsWith("gitlab.")) return "gitlab";
  throw new ForgeError("invalid", "Unsupported issue forge.");
}

export function repoParts(input: RepoRef, expected?: ForgeKind) {
  const repo = parseRepo(input);
  const [domain, ...parts] = repo.split("/");
  const kind = forgeKind(domain);
  if (parts.length > 2 && kind !== "gitlab") throw new ForgeError("invalid", "Nested groups require GitLab.");
  if (expected && expected !== kind) throw new ForgeError("invalid", "The repository belongs to a different forge.");
  return { repo, domain, kind, path: parts.join("/") };
}

async function checkoutRepo(directory: string, remote: string): Promise<RepoRef | undefined> {
  try {
    const url = (await git(directory, "config", "--get", `remote.${remote}.url`)).trim();
    return parseRemoteUrl(url) ? parseRepo(url) : undefined;
  } catch {
    return undefined;
  }
}

export async function walkUpIssueCheckout(store: string, cwd = process.cwd()): Promise<string | undefined> {
  if (process.env.PHREN_PATH?.trim() || findNearestPhrenPath(cwd) !== path.resolve(store)) return undefined;
  return gitRoot(cwd);
}

export async function repoForCheckout(directory: string): Promise<RepoRef | undefined> {
  const origin = await checkoutRepo(directory, "origin");
  if (origin?.startsWith("github.com/")) {
    const gitboy = await checkoutRepo(directory, "gitboy");
    if (gitboy?.startsWith("gitboy.")) return gitboy;
  }
  return origin;
}

export async function repoForProject(project: string, store?: string): Promise<RepoRef | undefined> {
  let root = store ?? findPhrenPath();
  if (!root) return undefined;
  const { storeName, projectName } = parseStoreQualified(project);
  if (!isValidProjectName(projectName)) return undefined;
  if (storeName) {
    try { root = resolveProject(root, project).store.path; }
    catch { return undefined; }
  }
  const config = readProjectConfig(root, projectName);
  const source = getProjectSourcePath(root, projectName, config);
  const currentCheckout = storeName ? undefined : await walkUpIssueCheckout(root);
  if (currentCheckout && (projectName === projectSlugFromPath(currentCheckout)
    || projectName === readRootManifest(root)?.primaryProject || source === currentCheckout)) {
    return repoForCheckout(currentCheckout);
  }

  const override = config.issues;
  if (override !== undefined && override !== null && typeof override !== "string") {
    throw new ForgeError("invalid", "The project's issues setting must be a repository reference.");
  }
  const configured = override?.trim();
  if (configured && !isShorthand(configured)) return repoParts(configured).repo;

  const directory = projectCheckoutCandidates(projectName, source).find(isGitRepository);
  const checkout = directory ? await repoForCheckout(directory) : undefined;
  return configured ? parseRepo(configured, checkout?.split("/")[0]) : checkout;
}
