import { readWithAccount, withWriteAccount } from "./git-selection.js";
import { hostInfo } from "./git-hosts.js";
import { z } from "zod";
import { listAcross, ForgeError, IssueListError, parseRepoForProject, providerFor, repoForProject, type Issue, type IssueEdit, type IssueList, type IssueListFailure, type IssueQuery, type IssueRef, type NewIssue, type RepoRef } from "../forge/issues.js";
import { listAllProjects } from "../store-routing.js";
import { BridgeError, type Json } from "./protocol.js";

/**
 * The phone's forge issue routes (docs/phren-hook.md#issues-from-the-phone):
 * a list and an item read, and the five writes. Every route is owner-only; the
 * writes also go through owner-proof.ts. All forge work lives in ../forge/.
 */

/** A list body is trimmed to this many characters; /v1/issues/item has the whole body. */
export const LIST_BODY_LIMIT = 2_000;
/** The phone drops off Tailscale on big bursts, so one list answer stays under this. */
export const ISSUES_RESPONSE_LIMIT = 256 * 1024;
const LIST_CHECKLIST_BYTES = 16 * 1024;
const LIST_ERRORS_BYTES = 32 * 1024;
const DEFAULT_REPO_TTL_MS = 5 * 60_000;

const issueNumber = z.number().int().min(1).max(2_147_483_647);
const repoRef = z.string().trim().min(3).max(300);
const projectRef = z.string().trim().min(1).max(200).optional();
const issueText = z.string().max(100_000);

export const issueListQuerySchema = z.object({
  repos: z.array(repoRef).max(64).optional(),
  state: z.enum(["open", "closed", "all"]).optional(),
  assignee: z.string().trim().min(1).max(200).optional(),
  label: z.string().trim().min(1).max(200).optional(),
  search: z.string().trim().min(1).max(300).optional(),
  limit: z.number().int().min(1).max(200).optional(),
}).strict();

export const issueItemQuerySchema = z.object({ project: projectRef, repo: repoRef, number: issueNumber }).strict();

/** The bodies mirror the MCP issue tools (../forge/issues.ts types). */
export const issueCreateSchema = z.object({
  project: projectRef, repo: repoRef,
  title: z.string().trim().min(1).max(1_000),
  body: issueText.optional(),
  checklist: z.array(z.string().trim().min(1).max(1_000)).max(200).optional(),
  labels: z.array(z.string().trim().min(1).max(100)).max(50).optional(),
}).strict();

export const issueEditSchema = z.object({
  project: projectRef, repo: repoRef,
  number: issueNumber,
  title: z.string().trim().min(1).max(1_000).optional(),
  body: issueText.optional(),
  checklist: z.array(z.object({ text: z.string().trim().min(1).max(1_000), done: z.boolean() }).strict()).max(200).optional(),
  addLabels: z.array(z.string().trim().min(1).max(100)).max(50).optional(),
  removeLabels: z.array(z.string().trim().min(1).max(100)).max(50).optional(),
  state: z.enum(["open", "closed"]).optional(),
}).strict();

export const issueCommentSchema = z.object({ project: projectRef, repo: repoRef, number: issueNumber, body: z.string().trim().min(1).max(100_000) }).strict();
/** `computer` defaults to the Hook's own computer name. */
export const issueClaimSchema = z.object({ project: projectRef, repo: repoRef, number: issueNumber, computer: z.string().trim().min(1).max(253).optional(), release: z.boolean().optional() }).strict();
export const issueCloseSchema = z.object({ project: projectRef, repo: repoRef, number: issueNumber, comment: z.string().trim().min(1).max(100_000).optional() }).strict();

/** Forge failures reach the phone as stable HTTP statuses and `forge-<code>` codes. */
const FORGE_STATUS: Record<ForgeError["code"], number> = {
  auth: 502, "not-found": 404, forbidden: 403, "rate-limited": 429, unavailable: 503, invalid: 400, conflict: 409,
};

function forgeBridgeError(error: unknown): never {
  if (!(error instanceof ForgeError)) throw error;
  const code = `forge-${error.code}`;
  if (error instanceof IssueListError) {
    const { errors, truncated } = boundedErrors(error.errors);
    const message = error.message.slice(0, 500);
    throw new BridgeError(FORGE_STATUS[error.code], message, {
      code, issues: [], errors, truncated: truncated || message !== error.message,
    });
  }
  throw new BridgeError(FORGE_STATUS[error.code], error.message, { code });
}

async function mapped<T>(run: () => Promise<T>): Promise<T> {
  try { return await run(); } catch (error) { return forgeBridgeError(error); }
}

export interface IssueRouteDeps {
  list(query: IssueQuery): Promise<IssueList>;
  get(ref: IssueRef): Promise<Issue>;
  create(input: NewIssue): Promise<Issue>;
  edit(ref: IssueRef, edit: IssueEdit): Promise<Issue>;
  comment(ref: IssueRef, body: string): Promise<{ url: string }>;
  claim(ref: IssueRef, computer: string, release?: boolean): Promise<Issue>;
  close(ref: IssueRef, comment?: string): Promise<Issue>;
  /** Every project this Hook's stores hold, as store-qualified references. */
  projects(store: string): Promise<string[]>;
  repoFor(project: string, store: string): Promise<RepoRef | undefined>;
  now(): number;
}

async function issueHost(repo: RepoRef) {
  const provider = await providerFor(repo);
  return hostInfo(provider.kind, { domain: repo.split("/")[0], webUrl: "https://" + repo, source: "url", remote: null });
}

const forgeDeps: IssueRouteDeps = {
  list: query => listAcross(query, async repo => {
    const { value, account } = await readWithAccount(process.cwd(), await issueHost(repo),
      async () => (await providerFor(repo)).list({ ...query, repos: [repo] }), () => true);
    return account ? value.map(issue => ({ ...issue, account })) : value;
  }),
  get: async ref => (await providerFor(ref.repo)).get(ref),
  create: async input => (await providerFor(input.repo)).create(input),
  edit: async (ref, edit) => (await providerFor(ref.repo)).edit(ref, edit),
  comment: async (ref, body) => (await providerFor(ref.repo)).comment(ref, body),
  claim: async (ref, computer, release) => (await providerFor(ref.repo)).claim(ref, computer, release),
  close: async (ref, comment) => (await providerFor(ref.repo)).close(ref, comment),
  projects: async store => listAllProjects(store).map(entry => `${entry.store.name}/${entry.projectName}`),
  repoFor: (project, store) => repoForProject(project, store),
  now: Date.now,
};

let deps: IssueRouteDeps = forgeDeps;
let defaultRepos: { store: string; at: number; repos: RepoRef[] } | undefined;

/** Tests swap the forge for a fake; the default repo cache goes with it. */
export function setIssueRouteDeps(overrides: Partial<IssueRouteDeps>): () => void {
  const previous = deps;
  deps = { ...forgeDeps, ...overrides };
  defaultRepos = undefined;
  return () => { deps = previous; defaultRepos = undefined; };
}

export function resetIssueRouteCache(): void { defaultRepos = undefined; }

/** Put the real forge back, for tests. */
export function resetIssueRouteDeps(): void { deps = forgeDeps; defaultRepos = undefined; }

/**
 * Every store project whose repository resolves, cached for five minutes: the
 * phone never names the repos, so this walk runs once per burst. Four projects
 * at a time, never one `git config` per project all at once.
 */
export async function defaultIssueRepos(store: string): Promise<RepoRef[]> {
  const now = deps.now();
  if (defaultRepos?.store === store && now - defaultRepos.at < DEFAULT_REPO_TTL_MS) return defaultRepos.repos;
  const projects = await deps.projects(store);
  const found: (RepoRef | undefined)[] = new Array(projects.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(4, projects.length) }, async () => {
    while (next < projects.length) {
      const index = next++;
      found[index] = await deps.repoFor(projects[index], store).catch(() => undefined);
    }
  }));
  const repos = [...new Set(found.filter((repo): repo is RepoRef => Boolean(repo)))];
  defaultRepos = { store, at: now, repos };
  return repos;
}

function jsonBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value));
}

/** Count brackets and separators against the same UTF-8 budget as each entry. */
function takeWithin<T>(entries: Iterable<T>, budget: number): T[] {
  const kept: T[] = [];
  let bytes = 2;
  for (const entry of entries) {
    const size = jsonBytes(entry);
    if (size + 2 > budget) continue;
    const separator = kept.length ? 1 : 0;
    if (bytes + size + separator > budget) break;
    kept.push(entry);
    bytes += size + separator;
  }
  return kept;
}

function boundedErrors(failures: IssueListFailure[]) {
  let clipped = false;
  function* previews() {
    for (const { repo, code, error } of failures) {
      clipped ||= repo.length > 300 || error.length > 500;
      yield { repo: repo.slice(0, 300), code, error: error.slice(0, 500) };
    }
  }
  const errors = takeWithin(previews(), LIST_ERRORS_BYTES);
  return { errors, truncated: clipped || errors.length < failures.length };
}

/** Full bodies and checklists are available on the item route. */
function listIssue(issue: Issue): Json {
  let clipped = false;
  function* previews() {
    for (const { text, done } of issue.checklist) {
      clipped ||= text.length > 1_000;
      yield { text: text.slice(0, 1_000), done };
    }
  }
  const checklist = takeWithin(previews(), LIST_CHECKLIST_BYTES);
  const body = issue.body.slice(0, LIST_BODY_LIMIT);
  const truncated = body !== issue.body || clipped || checklist.length < issue.checklist.length;
  return { ...issue, body, checklist, ...(truncated ? { truncated: true } : {}) };
}

function boundedList(result: IssueList): Json {
  const { errors, truncated } = boundedErrors(result.errors);
  // The empty issues array already contributes two bytes to the envelope.
  const budget = ISSUES_RESPONSE_LIMIT - jsonBytes({ issues: [], errors, truncated: false }) + 2;
  function* rows() {
    for (const issue of result.issues) yield listIssue(issue);
  }
  const issues = takeWithin(rows(), budget);
  return { issues, errors, truncated: truncated || issues.length < result.issues.length };
}

function reposFrom(url: URL): string[] {
  return url.searchParams.getAll("repos")
    .flatMap(value => value.split(","))
    .map(value => value.trim())
    .filter(Boolean);
}

/** A query value, with an empty one read as absent. */
function param(url: URL, name: string): string | undefined {
  const value = url.searchParams.get(name);
  return value === null || value === "" ? undefined : value;
}

function numberParam(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : (value as unknown as number);
}

/** `GET /v1/issues`: every named repo, or every store project's repo. */
export async function issueListRoute(url: URL, store: string): Promise<Json> {
  const repos = reposFrom(url);
  const state = param(url, "state"), assignee = param(url, "assignee"), label = param(url, "label");
  const search = param(url, "search"), limit = numberParam(param(url, "limit"));
  const query = issueListQuerySchema.parse({
    ...(repos.length ? { repos } : {}),
    ...(state === undefined ? {} : { state }),
    ...(assignee === undefined ? {} : { assignee }),
    ...(label === undefined ? {} : { label }),
    ...(search === undefined ? {} : { search }),
    ...(limit === undefined ? {} : { limit }),
  });
  const project = projectRef.parse(param(url, "project"));
  const resolved = { ...query, repos: query.repos?.length
    ? await mapped(() => Promise.all(repos.map(repo => parseRepoForProject(repo, project, store))))
    : project ? [await mapped(async () => deps.repoFor(project, store))].filter((repo): repo is string => !!repo)
      : await defaultIssueRepos(store) };
  return boundedList(await mapped(async () => deps.list(resolved)));
}

/** `GET /v1/issues/item`: one issue with its full body. */
export async function issueItemRoute(url: URL, store?: string): Promise<Json> {
  const query = issueItemQuerySchema.parse({ project: param(url, "project"), repo: param(url, "repo"), number: numberParam(param(url, "number")) });
  return mapped(async () => {
    const repo = await parseRepoForProject(query.repo, query.project, store);
    const { value: issue, account } = await readWithAccount(process.cwd(), await issueHost(repo),
      () => deps.get({ repo, number: query.number }), () => true);
    return account ? { issue, account } : { issue };
  });
}

/** `POST /v1/issues/{create,edit,comment,claim,close}` */
export async function issueWriteRoute(pathname: string, body: Json, computer: string, store?: string): Promise<Json> {
  const { expectedAccount, ...data } = body;
  if (typeof data.repo !== "string") return write(pathname, data, computer, store);
  return mapped(async () => {
    const repo = await parseRepoForProject(repoRef.parse(data.repo), projectRef.parse(data.project), store);
    return withWriteAccount(process.cwd(), await issueHost(repo), expectedAccount,
      () => write(pathname, { ...data, repo }, computer, store));
  });
}

async function write(pathname: string, data: Json, computer: string, store?: string): Promise<Json> {
  switch (pathname) {
    case "/v1/issues/create": {
      const input = issueCreateSchema.parse(data);
      const issue = await mapped(async () => deps.create({
        repo: await parseRepoForProject(input.repo, input.project, store), title: input.title,
        ...(input.body === undefined ? {} : { body: input.body }),
        ...(input.checklist === undefined ? {} : { checklist: input.checklist }),
        ...(input.labels === undefined ? {} : { labels: input.labels }),
      }));
      return { ok: true, issue };
    }
    case "/v1/issues/edit": {
      const input = issueEditSchema.parse(data);
      const { repo, number, project, ...edit } = input;
      const issue = await mapped(async () => deps.edit({ repo: await parseRepoForProject(repo, project, store), number }, edit));
      return { ok: true, issue };
    }
    case "/v1/issues/comment": {
      const input = issueCommentSchema.parse(data);
      const url = await mapped(async () => deps.comment({ repo: await parseRepoForProject(input.repo, input.project, store), number: input.number }, input.body));
      return { ok: true, url: url.url };
    }
    case "/v1/issues/claim": {
      const input = issueClaimSchema.parse(data);
      const issue = await mapped(async () => deps.claim({ repo: await parseRepoForProject(input.repo, input.project, store), number: input.number }, input.computer ?? computer, input.release));
      return { ok: true, issue };
    }
    case "/v1/issues/close": {
      const input = issueCloseSchema.parse(data);
      const issue = await mapped(async () => deps.close({ repo: await parseRepoForProject(input.repo, input.project, store), number: input.number }, input.comment));
      return { ok: true, issue };
    }
    default: throw new BridgeError(404, "Unknown Phren Hook route.");
  }
}
