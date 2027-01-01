import hosts from "../../git-hosts.json" with { type: "json" };
import type { GitHost, GitHostProvider, HostTerms, MergeRequest, RequestList } from "./git-hosts.js";
import type { ReviewFile, ReviewLook, ReviewParts, ReviewRemark, ReviewVerdict } from "./git-host-review.js";
import { trustNews, watchedChecks, watchedConflict, type WatchLook, type WatchNews, type WatchRequest } from "./git-host-watch.js";
import { resolveHostToken } from "./git-host-auth.js";
import { fillFromCommits } from "./git-host-gitlab.js";
import { apiRoot, HostApiError, hostJson, notThere, safeLink } from "./git-host-http.js";
import type { Json } from "./protocol.js";
import { git } from "./projects.js";
import { mergeableWord } from "../forge/links.js";

/** gitboy, the self-hosted forge, over its REST API (/api/v1). gitboy names a
 * pull request by `index`, and an older gitboy has no draft state, no aggregate review decision
 * and no web links in its answers, so this provider derives them: web pages
 * are `<origin>/<owner>/<repo>/pulls/<n>` and `/pipelines/<iid>?job=<id>`, a
 * review decision counts approvals on the head commit, and a newer gitboy
 * that sends `html_url`, `draft` or `review_decision` is taken at its word.
 * The token is GITBOY_TOKEN (for the domain GITBOY_HOST names) or the Hook's stored one, a gbp_ personal access
 * token with read:user and read:repo (write:repo to open or merge); gitboy's
 * "Phren Hook" token preset grants exactly those. A gitboy with head_branch and
 * sha filters gets them; an older one ignores them and the client filters below
 * still pick the right rows. */

export const PULL_TERMS: HostTerms = hosts.gitboy.request;

type Order = "failing" | "pending" | "passing" | "skipped" | "neutral";
const ORDER: Record<Order, number> = { failing: 0, pending: 1, passing: 2, skipped: 3, neutral: 4 };

/** A gitboy job or pipeline status as one state word. */
export function gitboyState(status: unknown, allowFailure = false): Order {
  switch (String(status ?? "").toLowerCase()) {
    case "success": return "passing";
    case "failed": case "failure": case "error": return allowFailure ? "neutral" : "failing";
    case "canceled": case "cancelled": return allowFailure ? "neutral" : "failing";
    case "skipped": return "skipped";
    default: return "pending"; // created, blocked, queued, claimed, running, pending
  }
}

function obj(value: unknown): Json {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Json : {};
}

function rows(value: unknown): Json[] {
  const list = Array.isArray(value) ? value : Array.isArray(obj(value).items) ? obj(value).items as unknown[] : [];
  return list.map(obj);
}

function stateOf(pull: Json): string {
  if (pull.merged_at) return "MERGED";
  return String(pull.state ?? "").toLowerCase() === "open" ? "OPEN" : "CLOSED";
}

interface Ctx { api: string; web: string; repo: string; token: string; domain: string; account: { source: string; user?: string } }

const SIGN_IN = (domain: string) =>
  `Phren has no gitboy token for ${domain}. Connect it from the desktop's Changes pane, or run phren bridge git-host set ${domain} gitboy on this computer with a personal access token that has read:user and read:repo (write:repo to open and merge); gitboy's Settings → Access tokens has a "Phren Hook" preset.`;

async function context(root: string, host: GitHost): Promise<Ctx | RequestList> {
  const repo = host.webUrl?.replace(/^https?:\/\/[^/]+\//, "") ?? "";
  if (!host.domain || repo.split("/").length !== 2) return { available: false, reason: "unknown-host", message: "This repository has no gitboy remote of the form owner/repo.", pulls: [], current: null };
  const api = await apiRoot(root, host.domain, `https://${host.domain}/api/v1`);
  const token = await resolveHostToken("gitboy", host.domain, { origin: new URL(api).origin });
  if (!token) return { available: false, reason: "auth", message: SIGN_IN(host.domain), pulls: [], current: null };
  return { api, web: api.replace(/\/api\/v1$/, ""), repo, token: token.token, domain: host.domain, account: { source: token.source, ...(token.user ? { user: token.user } : {}) } };
}

function call<T = unknown>(ctx: Ctx, path: string, init: { method?: "GET" | "POST"; body?: Json } = {}) {
  return hostJson<T>(`${ctx.api}/repos/${ctx.repo}${path}`, { token: ctx.token, scheme: "bearer", ...init });
}

/** Whether a pull request's head lives in this repository rather than a fork
 * with a branch of the same name. gitboy names it in `head_repository`
 * (owner_username, name); a row without one is taken as this repository's. */
export function sameRepository(ctx: Pick<Ctx, "repo">, pull: Json): boolean {
  const head = obj(pull.head_repository);
  if (typeof head.owner_username !== "string" || typeof head.name !== "string") return true;
  return `${head.owner_username}/${head.name}`.toLowerCase() === ctx.repo.toLowerCase();
}

/** Whether the branch was pushed: its remote-tracking ref, read locally so an
 * error path never waits on the network or a credential prompt. */
async function remoteHasBranch(root: string, remote: string, branch: string): Promise<boolean> {
  return git(root, "show-ref", "--verify", "--quiet", `refs/remotes/${remote}/${branch}`).then(() => true, () => false);
}

/** gitboy's reasons it will not merge: a 409's `details`, else the message. */
export function refusalReasons(error: HostApiError): string {
  const body = obj(error.body);
  const details = Array.isArray(body.details) ? body.details.map(item => String(item).slice(0, 300)).filter(Boolean).slice(0, 10) : [];
  const message = error.message.replace(/^.*? answered \d+:? ?/, "");
  if (details.length) return `${message && message !== "Pull request cannot be merged" ? `${message}: ` : ""}${details.join("; ")}`;
  return message || "gitboy says it can't be merged yet.";
}

function pullUrl(ctx: Ctx, pull: Json): string {
  return safeLink(pull.html_url) ?? `${ctx.web}/${ctx.repo}/pulls/${pull.index ?? pull.number}`;
}

function listed(ctx: Ctx, pull: Json): Json {
  const number = typeof pull.index === "number" ? pull.index : pull.number;
  return { number, title: String(pull.title ?? ""), head: String(pull.head_branch ?? ""), base: String(pull.base_branch ?? ""),
    ...(typeof pull.head_sha === "string" && pull.head_sha ? { headSha: pull.head_sha } : {}),
    author: String(pull.author_username ?? ""), url: pullUrl(ctx, pull), draft: pull.draft === true, state: stateOf(pull),
    updated: String(pull.updated_at ?? "") };
}

/** GitHub's reviewDecision from gitboy's reviews: each reviewer's latest
 * verdict on the head commit, the author's own left out. */
export function gitboyReviewDecision(pull: Json): string | undefined {
  if (typeof pull.review_decision === "string" && pull.review_decision) return pull.review_decision.toUpperCase();
  const head = String(pull.head_sha ?? "");
  const latest = new Map<string, string>();
  for (const review of rows(pull.reviews).sort((a, b) => String(a.created_at ?? "").localeCompare(String(b.created_at ?? "")))) {
    const who = String(review.reviewer_username ?? review.reviewer_id ?? "");
    if (!who || who === pull.author_username) continue;
    const state = String(review.state ?? "");
    if (state === "changes_requested") latest.set(who, state);
    else if (state === "approved" && (!head || review.commit_sha === head)) latest.set(who, state);
  }
  const verdicts = [...latest.values()];
  if (verdicts.includes("changes_requested")) return "CHANGES_REQUESTED";
  const blockers = Array.isArray(pull.merge_blockers) ? pull.merge_blockers.map(String) : [];
  if (blockers.some(text => /approval/i.test(text))) return "REVIEW_REQUIRED";
  return verdicts.includes("approved") ? "APPROVED" : undefined;
}

/** gitboy's mergeability and blockers in GitHub's mergeStateStatus words. */
export function gitboyMergeState(pull: Json): { mergeState?: string; mergeDetail?: string; blockers?: string[] } {
  const blockers = (Array.isArray(pull.merge_blockers) ? pull.merge_blockers : []).map(text => String(text).slice(0, 300)).slice(0, 20);
  const status = String(pull.status ?? "");
  if (stateOf(pull) !== "OPEN") return {};
  if (status === "conflict") return { mergeState: "DIRTY", mergeDetail: "Has merge conflicts", ...(blockers.length ? { blockers } : {}) };
  if (status === "checking" || status === "") return { mergeState: "UNKNOWN", mergeDetail: "Checking mergeability", ...(blockers.length ? { blockers } : {}) };
  if (status === "empty" || status === "ancestor") return { mergeState: "UNKNOWN", mergeDetail: "No changes to merge" };
  if (status === "error") return { mergeState: "UNKNOWN", mergeDetail: "gitboy could not check mergeability" };
  if (blockers.length) return { mergeState: "BLOCKED", mergeDetail: blockers[0], blockers };
  return { mergeState: "CLEAN", mergeDetail: "Ready to merge" };
}

/** The head commit's pipeline jobs, newest attempt of each; failing first. */
async function jobsFor(ctx: Ctx, pull: Json): Promise<{ runs: Json[]; pipeline?: Json }> {
  const sha = String(pull.head_sha ?? "");
  const branch = String(pull.head_branch ?? "");
  if (!sha || !branch) return { runs: [] };
  const { json } = await call<unknown>(ctx, `/pipelines?branch=${encodeURIComponent(branch)}&sha=${encodeURIComponent(sha)}&limit=20`).catch(() => ({ json: [] as unknown }));
  const pipeline = rows(json).filter(p => p.sha === sha).sort((a, b) => Number(b.iid ?? 0) - Number(a.iid ?? 0))[0];
  if (!pipeline || pipeline.iid === undefined) return { runs: [] };
  const { json: detail } = await call<Json>(ctx, `/pipelines/${pipeline.iid}`).catch(() => ({ json: {} as Json }));
  const newest = new Map<string, Json>();
  for (const job of rows(obj(detail).jobs)) {
    const name = String(job.name ?? "Job");
    const seen = newest.get(name);
    if (!seen || Number(job.attempt ?? 0) >= Number(seen.attempt ?? 0)) newest.set(name, job);
  }
  const pipelineUrl = `${ctx.web}/${ctx.repo}/pipelines/${pipeline.iid}`;
  const runs = [...newest.values()].map(job => {
    const state = gitboyState(job.status, job.allow_failure === true);
    const seconds = job.started_at && job.finished_at ? Math.max(0, Math.round((Date.parse(String(job.finished_at)) - Date.parse(String(job.started_at))) / 1000)) : undefined;
    return { name: String(job.name ?? "Job").slice(0, 200), state, ...(job.stage ? { workflow: String(job.stage).slice(0, 200) } : {}),
      url: job.id ? `${pipelineUrl}?job=${encodeURIComponent(String(job.id))}` : pipelineUrl,
      ...(seconds !== undefined && Number.isFinite(seconds) ? { seconds } : {}),
      ...(typeof job.failure_reason === "string" && job.failure_reason ? { detail: job.failure_reason.slice(0, 300) } : {}) };
  }).sort((a, b) => ORDER[a.state] - ORDER[b.state]).slice(0, 100);
  return { runs, pipeline: { id: pipeline.iid as number, state: gitboyState(obj(detail).status ?? pipeline.status), url: pipelineUrl } };
}

/** Commit statuses, when there is no pipeline to read jobs from. */
function statusRuns(pull: Json): Json[] {
  return rows(pull.checks).filter(check => check.context !== "gitboy/pipeline").map(check => {
    const url = safeLink(check.target_url);
    return { name: String(check.context ?? "Check").replace(/^gitboy\//, "").slice(0, 200), state: gitboyState(check.state), ...(url ? { url } : {}) };
  }).sort((a, b) => ORDER[a.state] - ORDER[b.state]).slice(0, 100);
}

function rollup(runs: Json[]): "passing" | "failing" | "pending" | null {
  if (!runs.length) return null;
  const states = runs.map(run => run.state);
  if (states.includes("failing")) return "failing";
  return states.includes("pending") ? "pending" : "passing";
}

async function currentRequest(ctx: Ctx, branch: string): Promise<Json | null> {
  if (!branch) return null;
  // gitboy can't filter by head branch: read the newest and pick this branch's.
  const { json } = await call<unknown>(ctx, `/pulls?state=all&limit=100&head_branch=${encodeURIComponent(branch)}`);
  const mine = rows(json).filter(pull => pull.head_branch === branch && sameRepository(ctx, pull))
    .sort((a, b) => Number(stateOf(b) === "OPEN") - Number(stateOf(a) === "OPEN") || String(b.updated_at ?? "").localeCompare(String(a.updated_at ?? "")))[0];
  const index = mine?.index ?? mine?.number;
  if (index === undefined) return null;
  return requestDetail(ctx, obj((await call<Json>(ctx, `/pulls/${index}`)).json));
}

/** A request as its page shows it, from gitboy's full answer. */
async function requestDetail(ctx: Ctx, pull: Json): Promise<Json> {
  const { runs: jobs, pipeline } = await jobsFor(ctx, pull);
  const checkRuns = jobs.length ? jobs : statusRuns(pull);
  const reviewDecision = gitboyReviewDecision(pull);
  const approvals = new Set(rows(pull.reviews).filter(review => review.state === "approved" && review.reviewer_username !== pull.author_username
    && (!pull.head_sha || review.commit_sha === pull.head_sha)).map(review => String(review.reviewer_username ?? review.reviewer_id))).size;
  const conflicted = Array.isArray(pull.conflicted_files) ? pull.conflicted_files.length : 0;
  return { ...listed(ctx, pull), checks: rollup(checkRuns), checkRuns,
    ...(reviewDecision ? { reviewDecision } : {}),
    ...gitboyMergeState(pull),
    ...(pipeline ? { pipeline } : {}),
    ...(approvals ? { approvals: { given: approvals } } : {}),
    ...(typeof pull.comment_count === "number" ? { comments: pull.comment_count } : Array.isArray(pull.comments) ? { comments: pull.comments.length } : {}),
    ...(typeof pull.commits_behind === "number" ? { behind: pull.commits_behind } : {}),
    ...(typeof pull.commits_ahead === "number" ? { ahead: pull.commits_ahead } : {}),
    ...(conflicted ? { conflicts: true } : {}) };
}

/** Who may write here by gitboy's own list: the owner, the account that asks when it may, and the
 * collaborators who can push. The list is for administrators; where it is refused, and for rights that
 * come from a team, nothing says so and the answer is no. */
async function writersOf(ctx: Ctx, viewer: string): Promise<(name: string) => boolean> {
  const repository = obj((await call<Json>(ctx, "")).json), pushes = (row: Json) => row.access_mode === "write" || row.access_mode === "admin";
  const { json } = await call<unknown>(ctx, "/collaborators").catch(notThere);
  const names = new Set([repository.owner_username, ...(pushes(repository) ? [viewer] : []), ...rows(json).filter(row => pushes(row) && row.is_restricted !== true).map(row => row.username)]
    .filter(name => typeof name === "string" && name).map(name => String(name).toLowerCase()));
  return name => names.has(name.toLowerCase());
}

/** The comments on lines. A discussion's own times do not change when somebody answers in it, only its
 * count does, so a discussion is read again when that moved. Newest count and comments, by discussion. */
const discussions = new Map<string, { count: number; comments: Json[] }>();
const MAX_DISCUSSIONS = 1_000;

async function paged(ctx: Ctx, route: string, key: string): Promise<Json[]> {
  const all: Json[] = [];
  for (let page = 0, cursor = ""; page < 10; page++) {
    const answer = obj((await call<Json>(ctx, `${route}?limit=50${cursor && `&cursor=${encodeURIComponent(cursor)}`}`)).json);
    all.push(...rows(answer[key]));
    if (typeof answer.next_cursor !== "string" || !answer.next_cursor) break;
    cursor = answer.next_cursor;
  }
  return all;
}
const discussionsOf = (ctx: Ctx, number: number): Promise<Json[]> => paged(ctx, `/pulls/${number}/discussions`, "items").catch(error => {
  if (error instanceof HostApiError && error.status === 404) return []; // a gitboy from before line comments
  throw error;
});
const discussionComments = (ctx: Ctx, number: number, thread: Json): Promise<Json[]> => paged(ctx, `/pulls/${number}/discussions/${encodeURIComponent(String(thread.id))}/comments`, "comments");

async function lineComments(ctx: Ctx, number: number): Promise<Json[]> {
  const threads = await discussionsOf(ctx, number);
  const found: Json[] = [];
  for (const thread of threads) {
    const key = `${ctx.api} ${ctx.repo} ${String(thread.id)}`, count = Number(thread.comment_count);
    let known = discussions.get(key);
    if (!known || known.count !== count) {
      known = { count, comments: (await discussionComments(ctx, number, thread))
        .map(({ id, author_username, created_at }) => ({ id, author_username, created_at })) };
      if (discussions.size >= MAX_DISCUSSIONS) discussions.delete(discussions.keys().next().value!);
    }
    discussions.delete(key); discussions.set(key, known);
    found.push(...known.comments);
  }
  return found;
}

async function watchRequest(ctx: Ctx, number: number, seen?: WatchRequest["seen"]): Promise<WatchLook> {
  const pull = obj((await call<Json>(ctx, `/pulls/${number}`)).json);
  const detail = await requestDetail(ctx, pull), state = stateOf(pull).toLowerCase() as WatchLook["state"], updated = String(pull.updated_at ?? "");
  const look: WatchLook = { state, url: pullUrl(ctx, pull), base: String(pull.base_branch ?? ""), headSha: String(pull.head_sha ?? ""), updated,
    checks: detail.checks as WatchLook["checks"], ...watchedChecks(rows(detail.checkRuns)), fork: !pull.head_repository || !sameRepository(ctx, pull), conflict: watchedConflict(detail.mergeState) };
  if (state !== "open") return look;
  // Neither a review nor a comment on a line moves the request's `updated_at`, so they are looked at every time.
  const reviews = rows(pull.reviews).filter(row => row.created_at && !row.imported_source && (row.state === "changes_requested" || (row.state === "commented" && String(row.body ?? "").trim())));
  // What happened to the request stands among its comments as `event`.
  const comments = rows(pull.comments).filter(row => row.created_at && row.kind === "comment" && !row.imported_source);
  const lines = (await lineComments(ctx, number)).filter(row => row.created_at);
  if (!reviews.length && !comments.length && !lines.length) { look.news = []; return look; }
  const viewer = ctx.account.user ?? String(obj((await hostJson<Json>(`${ctx.api}/user`, { token: ctx.token, scheme: "bearer" })).json).username ?? "");
  // An agent token speaks for an agent, whoever it belongs to.
  const news = (kind: WatchNews["kind"], prefix: string, row: Json, author: string): WatchNews => ({ id: `${prefix}${row.id}`, kind, author, at: String(row.created_at),
    own: !!viewer && author.toLowerCase() === viewer.toLowerCase(), trusted: !row.agent_token_id, ...(row.state === "changes_requested" ? { changes: true } : {}) });
  let writers: Promise<(name: string) => boolean> | undefined;
  look.news = await trustNews([...reviews.map(row => news("review", "r", row, String(row.reviewer_username ?? ""))), ...comments.map(row => news("comment", "c", row, String(row.author_username ?? ""))),
    ...lines.map(row => news("comment", "l", row, String(row.author_username ?? "")))], seen, async author => (await (writers ??= writersOf(ctx, viewer)))(author));
  return look;
}

async function reviewLook(ctx: Ctx, number: number): Promise<ReviewLook> {
  const pull = obj((await call<Json>(ctx, `/pulls/${number}`)).json), headSha = String(pull.head_sha ?? ""), baseSha = String(pull.base_sha ?? ""), author = String(pull.author_username ?? "");
  const [viewer, diff, threads] = await Promise.all([
    ctx.account.user ?? hostJson<Json>(`${ctx.api}/user`, { token: ctx.token, scheme: "bearer" }).then(({ json }) => String(obj(json).username ?? "")),
    stateOf(pull) === "OPEN" ? call<Json>(ctx, `/pulls/${number}/review-diff?expected_head_sha=${headSha}&expected_base_sha=${baseSha}`).then(({ json }) => rows(obj(json).files)) : [], discussionsOf(ctx, number)]);
  const mine = (name: unknown) => !!viewer && String(name ?? "").toLowerCase() === viewer.toLowerCase();
  const verdict = (state: unknown): ReviewVerdict | undefined => state === "approved" ? "approve" : state === "changes_requested" ? "changes" : undefined;
  const remarks: ReviewRemark[] = [];
  for (let start = 0; start < threads.length; start += 8) for (const [thread, comments] of await Promise.all(threads.slice(start, start + 8).map(async thread => [thread, await discussionComments(ctx, number, thread)] as const))) {
    for (const row of comments) remarks.push({ id: `l${row.id}`, author: String(row.author_username ?? ""), own: mine(row.author_username), at: String(row.created_at ?? ""), body: String(row.body ?? ""),
      path: String(thread.path ?? ""), side: thread.side === "old" ? "old" : "new", line: thread.outdated === true || typeof thread.line !== "number" ? null : thread.line });
  }
  const reviews = rows(pull.reviews).filter(row => mine(row.reviewer_username)).sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
  const last = reviews.filter(row => verdict(row.state)).at(-1), standing = last?.commit_sha === headSha ? verdict(last.state) : undefined;
  return { number, title: String(pull.title ?? ""), url: pullUrl(ctx, pull), author, head: String(pull.head_branch ?? ""), base: String(pull.base_branch ?? ""), state: stateOf(pull).toLowerCase() as ReviewLook["state"], headSha, account: viewer, own: mine(author),
    files: diff.map((row): ReviewFile => {
      const text = rows(row.lines), first = text.findIndex(line => line.kind === "hunk"), count = (kind: string) => text.filter(line => line.kind === kind).length, old = typeof row.old_path === "string" && row.old_path !== row.path ? row.old_path : "";
      return { path: String(row.path ?? ""), ...(old ? { oldPath: old } : {}), status: /^[ADMR]/.test(String(row.status)) ? String(row.status)[0] as ReviewFile["status"] : old ? "R" : "M", additions: count("added"), deletions: count("removed"),
        ...(row.binary === true || first < 0 ? {} : { patch: text.slice(first).map(line => String(line.text ?? "")).join("\n") }) };
    }), truncated: false, remarks, said: reviews.map(row => ({ id: `r${row.id}`, body: String(row.body ?? ""), ...(verdict(row.state) ? { verdict: verdict(row.state) } : {}), headSha: String(row.commit_sha ?? "") })),
    ...(standing && standing !== "comment" ? { standing } : {}), anchor: { baseSha } };
}

/** gitboy takes each line by itself, then the verdict; both are refused once the branch moved. */
async function reviewSend(ctx: Ctx, number: number, parts: ReviewParts, look: ReviewLook): Promise<void> {
  for (const note of parts.notes) await call(ctx, `/pulls/${number}/discussions`, { method: "POST", body: { expected_head_sha: look.headSha, expected_base_sha: look.anchor?.baseSha, path: note.path, side: note.side, line: note.line, body: note.body } });
  const verdict = parts.verdict === "approve" ? "approved" : parts.verdict === "changes" ? "changes_requested" : "commented";
  if (parts.body || verdict !== "commented") await call(ctx, `/pulls/${number}/reviews`, { method: "POST", body: { expected_head_sha: look.headSha, state: verdict, body: parts.body ?? "" } });
}

function failed(error: unknown, domain: string): RequestList {
  if (error instanceof HostApiError) return { available: false, reason: error.reason, message: error.reason === "auth" ? `${error.message} ${SIGN_IN(domain)}` : error.message, pulls: [], current: null };
  return { available: false, reason: "failed", message: error instanceof Error ? error.message : String(error), pulls: [], current: null };
}

/** Whether this gitboy has draft pull requests: any pull request it lists
 * carries a `draft` key. */
async function hasDraftState(ctx: Ctx, listed: unknown): Promise<boolean> {
  const sample = rows(listed).length ? rows(listed) : rows((await call<unknown>(ctx, "/pulls?state=all&limit=1").catch(() => ({ json: [] }))).json);
  return sample.some(pull => typeof pull.draft === "boolean");
}

async function contextOrThrow(root: string, host: GitHost): Promise<Ctx> {
  const ctx = await context(root, host);
  if (!("api" in ctx)) throw new HostApiError(ctx.reason === "auth" ? "auth" : "failed", ctx.message ?? "gitboy is not reachable.");
  return ctx;
}

export const gitboy: GitHostProvider = {
  kind: "gitboy",
  name: hosts.gitboy.name,
  terms: PULL_TERMS,
  supported: true,

  async list(root, branch, host) {
    const ctx = await context(root, host);
    if (!("api" in ctx)) return ctx;
    try {
      const [{ json }, current] = await Promise.all([call<unknown>(ctx, "/pulls?state=open&limit=50"), currentRequest(ctx, branch)]);
      return { available: true, pulls: rows(json).map(pull => listed(ctx, pull)), current, account: ctx.account };
    } catch (error) { return failed(error, ctx.domain); }
  },

  async open(root, branch, draft, host, fields = {}) {
    const ctx = await context(root, host);
    if (!("api" in ctx)) return { ok: false, reason: ctx.reason, message: ctx.message };
    try {
      const { json: open } = await call<unknown>(ctx, `/pulls?state=open&limit=100&head_branch=${encodeURIComponent(branch)}`);
      const existing = rows(open).find(pull => pull.head_branch === branch);
      if (existing) return { ok: true, url: pullUrl(ctx, existing), number: existing.index as number, branch, existing: true };
      const { json: repo } = await call<Json>(ctx, "");
      const main = String(obj(repo).default_branch ?? "main"), target = fields.base || main;
      const commits = await fillFromCommits(root, `${host.remote ?? "origin"}/${target}`, branch, `${host.remote ?? "origin"}/${main}`);
      const fill = { title: fields.title || commits.title, body: fields.body || commits.body };
      // A gitboy with draft pull requests sends `draft` on every one; an older
      // one has none, and the title says it, as GitLab's convention does.
      const native = draft && await hasDraftState(ctx, open);
      const title = draft && !native && !/^draft:/i.test(fill.title) ? `Draft: ${fill.title}` : fill.title;
      const { json } = await call<Json>(ctx, "/pulls", { method: "POST", body: { head_branch: branch, base_branch: target, title, body: fill.body, ...(native ? { draft: true } : {}) } });
      const pull = obj(json);
      return { ok: true, url: pullUrl(ctx, pull), number: (pull.index ?? pull.number) as number, branch, draft };
    } catch (error) {
      if (error instanceof HostApiError && error.status === 400 && /no changes|nothing to compare|no mergeable changes|choose different source and target/i.test(error.message)) return { ok: false, reason: "failed", message: `${branch} has no changes against the default branch.` };
      // gitboy answers 500 (not 404) for a branch it doesn't have yet; ask git.
      if (error instanceof HostApiError && (error.status === 404 || error.status === 500) && !await remoteHasBranch(root, host.remote ?? "origin", branch)) {
        return { ok: false, reason: "not-found", message: `Push ${branch} to gitboy first, then open the pull request.` };
      }
      const result = failed(error, ctx.domain);
      return { ok: false, reason: result.reason ?? "failed", message: result.message ?? "gitboy refused the pull request." };
    }
  },

  async merge(root, request: MergeRequest, host) {
    const ctx = await context(root, host);
    if (!("api" in ctx)) return { ok: false, reason: ctx.reason, message: ctx.message };
    try {
      // gitboy needs both heads for a rebase; the base guard is harmless for the others.
      const { json: detail } = await call<Json>(ctx, `/pulls/${request.number}`).catch(() => ({ json: {} as Json }));
      const baseSha = typeof obj(detail).base_sha === "string" ? obj(detail).base_sha as string : undefined;
      const { json } = await call<Json>(ctx, `/pulls/${request.number}/merge`, { method: "POST", body: {
        method: request.method, ...(request.expectedHeadSha ? { expected_head_sha: request.expectedHeadSha } : {}),
        ...(baseSha ? { expected_base_sha: baseSha } : {}) } });
      const result = obj(json);
      return { ok: true, number: request.number, method: request.method, ...(typeof result.merge_commit_sha === "string" ? { mergeCommit: result.merge_commit_sha } : {}) };
    } catch (error) {
      if (error instanceof HostApiError && (error.status === 409 || error.status === 422 || error.status === 400)) {
        return { ok: false, reason: "blocked", message: refusalReasons(error) };
      }
      if (error instanceof HostApiError && error.status === 403) return { ok: false, reason: "auth", message: "The gitboy token can read but not merge here; it needs write:repo, and your account needs merge rights on the branch." };
      const result = failed(error, ctx.domain);
      return { ok: false, reason: result.reason ?? "failed", message: result.message ?? "gitboy refused the merge." };
    }
  },

  review: {
    look: async (root, request, host) => reviewLook(await contextOrThrow(root, host), request.number),
    send: async (root, request, parts, look, host) => reviewSend(await contextOrThrow(root, host), request.number, parts, look),
  },

  async watch(root, request, host) {
    const ctx = await context(root, host);
    if (!("api" in ctx)) throw new Error(String(ctx.message));
    return watchRequest(ctx, request.number, request.seen);
  },

  async item(root, kind, number, host) {
    const ctx = await contextOrThrow(root, host);
    const { json } = await call<Json>(ctx, `/${kind === "pull" ? "pulls" : "issues"}/${number}`);
    const value = obj(json);
    const title = typeof value.title === "string" ? { title: value.title.slice(0, 300) } : {};
    const closedAt = typeof value.closed_at === "string" && value.closed_at ? { closedAt: value.closed_at } : {};
    if (kind === "issue") return { state: String(value.state ?? "").toLowerCase() === "open" ? "open" : "closed", ...title, ...closedAt };
    const state = stateOf(value) === "MERGED" ? "merged" : stateOf(value) === "OPEN" ? "open" : "closed";
    const { runs } = state === "open" ? await jobsFor(ctx, value) : { runs: [] };
    const draft = value.draft === true || (value.draft === undefined && /^draft:/i.test(String(value.title ?? "")));
    return { state, ...title, ...closedAt, draft, checks: rollup(runs.length ? runs : statusRuns(value)),
      ...(state === "open" ? { mergeable: mergeableWord(gitboyMergeState(value).mergeState, draft) } : {}),
      ...(typeof value.head_branch === "string" ? { head: value.head_branch } : {}),
      ...(typeof value.merged_at === "string" && value.merged_at ? { mergedAt: value.merged_at } : {}) };
  },

  async recent(root, host) {
    const ctx = await contextOrThrow(root, host);
    const { json } = await call<unknown>(ctx, "/pulls?state=all&limit=50");
    return rows(json).filter(pull => sameRepository(ctx, pull) && typeof (pull.index ?? pull.number) === "number").map(pull => {
      const state = stateOf(pull);
      return { number: (pull.index ?? pull.number) as number, url: pullUrl(ctx, pull), state: state === "MERGED" ? "merged" as const : state === "OPEN" ? "open" as const : "closed" as const,
        head: String(pull.head_branch ?? ""), body: String(pull.body ?? "").slice(0, 65_536) };
    });
  },

  async whoami(root, host, token, checkedApi) {
    if (!host.domain) throw new HostApiError("failed", "This repository has no gitboy remote.");
    const api = checkedApi ?? await apiRoot(root, host.domain, `https://${host.domain}/api/v1`);
    const { json } = await hostJson<Json>(`${api}/user`, { token, scheme: "bearer" });
    const user = obj(json);
    const agent = obj(user.agent_token);
    const identity = {
      ...(typeof agent.name === "string" && agent.name ? { name: agent.name } : {}),
      ...(Array.isArray(agent.repo_ids) ? { repo_ids: agent.repo_ids } : {}),
      ...(typeof agent.expires_at === "string" && agent.expires_at ? { expires_at: agent.expires_at } : {}),
    };
    return { user: String(user.username ?? ""), ...(Object.keys(agent).length ? { agent: identity, agent_token: identity } : {}) };
  },
};
