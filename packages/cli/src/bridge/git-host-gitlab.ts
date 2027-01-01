import hosts from "../../git-hosts.json" with { type: "json" };
import type { GitHost, GitHostProvider, HostTerms, MergeRequest, RequestList } from "./git-hosts.js";
import type { ReviewFile, ReviewLook, ReviewParts, ReviewRemark } from "./git-host-review.js";
import { trustNews, watchedChecks, watchedConflict, type WatchLook, type WatchNews, type WatchRequest } from "./git-host-watch.js";
import { resolveHostToken } from "./git-host-auth.js";
import { apiRoot, HostApiError, hostJson, notThere, safeLink } from "./git-host-http.js";
import { git } from "./projects.js";
import type { Json } from "./protocol.js";

/** GitLab, gitlab.com or self-hosted, over its REST API (v4). The token is
 * GITLAB_TOKEN, the Hook's stored one, or glab's own sign-in, so glab itself
 * is optional. Merge requests come back in the same shape as GitHub's pull
 * requests; pipeline jobs are the checks, and the stage reads as the workflow. */

export const MERGE_TERMS: HostTerms = hosts.gitlab.request;

type Order = "failing" | "pending" | "passing" | "skipped" | "neutral";
const ORDER: Record<Order, number> = { failing: 0, pending: 1, passing: 2, skipped: 3, neutral: 4 };

/** A pipeline or job status as one state word. An allowed failure is neutral:
 * it doesn't block the merge request. */
export function gitlabState(status: unknown, allowFailure = false): Order {
  switch (String(status ?? "").toLowerCase()) {
    case "success": return "passing";
    case "failed": return allowFailure ? "neutral" : "failing";
    case "canceled": case "canceling": return allowFailure ? "neutral" : "failing";
    case "skipped": return "skipped";
    case "manual": return "neutral";
    default: return "pending"; // created, waiting_for_resource, preparing, pending, running, scheduled
  }
}

export function gitlabRollup(states: Order[]): "passing" | "failing" | "pending" | null {
  if (!states.length) return null;
  if (states.includes("failing")) return "failing";
  return states.includes("pending") ? "pending" : "passing";
}

/** What `detailed_merge_status` means, in GitHub's mergeStateStatus words
 * (which the clients already colour) plus GitLab's own sentence. */
export function gitlabMergeState(detail: unknown): { mergeState?: string; mergeDetail?: string } {
  const value = String(detail ?? "");
  const map: Record<string, [string, string]> = {
    mergeable: ["CLEAN", "Ready to merge"],
    conflict: ["DIRTY", "Has merge conflicts"],
    need_rebase: ["BEHIND", "Needs a rebase onto the target branch"],
    ci_must_pass: ["BLOCKED", "Waiting for the pipeline to pass"],
    ci_still_running: ["BLOCKED", "Pipeline still running"],
    not_approved: ["BLOCKED", "Needs approval"],
    discussions_not_resolved: ["BLOCKED", "Has unresolved threads"],
    draft_status: ["DRAFT", "Draft"],
    blocked_status: ["BLOCKED", "Blocked by another merge request"],
    requested_changes: ["BLOCKED", "Changes requested"],
    jira_association_missing: ["BLOCKED", "Needs a Jira issue"],
    merge_request_blocked: ["BLOCKED", "Blocked"],
    external_status_checks: ["BLOCKED", "Waiting for external status checks"],
    not_open: ["UNKNOWN", "Not open"],
    checking: ["UNKNOWN", "Checking mergeability"],
    unchecked: ["UNKNOWN", "Not checked yet"],
    preparing: ["UNKNOWN", "Preparing"],
  };
  const hit = map[value];
  return hit ? { mergeState: hit[0], mergeDetail: hit[1] } : value ? { mergeState: "UNKNOWN", mergeDetail: value.replace(/_/g, " ") } : {};
}

function upper(state: unknown): string {
  const value = String(state ?? "").toLowerCase();
  return value === "opened" ? "OPEN" : value === "locked" ? "CLOSED" : value.toUpperCase();
}

function obj(value: unknown): Json {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Json : {};
}

function projectPath(host: GitHost): string | null {
  if (!host.webUrl || !host.domain) return null;
  const path = host.webUrl.replace(/^https?:\/\/[^/]+\//, "");
  return path || null;
}

const SIGN_IN = (domain: string) =>
  `Phren has no GitLab token for ${domain}. Connect it from the desktop's Changes pane, run phren bridge git-host set ${domain} gitlab on this computer, or sign in with glab auth login.`;

interface Ctx { base: string; oauth?: boolean; token: string; project: string; domain: string; account: { source: string; user?: string } }

async function context(root: string, host: GitHost): Promise<Ctx | RequestList> {
  const path = projectPath(host);
  if (!host.domain || !path) return { available: false, reason: "unknown-host", message: "This repository has no GitLab remote.", pulls: [], current: null };
  const base = await apiRoot(root, host.domain, `https://${host.domain}/api/v4`);
  const token = await resolveHostToken("gitlab", host.domain, { origin: new URL(base).origin });
  if (!token) return { available: false, reason: "auth", message: SIGN_IN(host.domain), pulls: [], current: null };
  return { base, oauth: token.oauth, token: token.token, project: encodeURIComponent(path), domain: host.domain, account: { source: token.source, ...(token.user ? { user: token.user } : {}) } };
}

function call<T = unknown>(ctx: Ctx, path: string, init: { method?: "GET" | "POST" | "PUT"; body?: Json } = {}) {
  return hostJson<T>(`${ctx.base}/projects/${ctx.project}${path}`, { token: ctx.token, scheme: ctx.oauth ? "bearer" : "private-token", ...init });
}

function listed(mr: Json): Json {
  const author = obj(mr.author);
  return { number: mr.iid, title: String(mr.title ?? ""), head: String(mr.source_branch ?? ""), base: String(mr.target_branch ?? ""),
    ...(typeof mr.sha === "string" && mr.sha ? { headSha: mr.sha } : {}),
    author: String(author.username ?? author.name ?? ""), url: safeLink(mr.web_url) ?? "", draft: mr.draft === true || mr.work_in_progress === true,
    state: upper(mr.state), updated: String(mr.updated_at ?? "") };
}

/** The branch's merge request with its pipeline jobs, approvals and merge state. */
async function currentRequest(ctx: Ctx, branch: string): Promise<Json | null> {
  if (!branch) return null;
  const { json: found } = await call<unknown[]>(ctx, `/merge_requests?source_branch=${encodeURIComponent(branch)}&state=all&order_by=updated_at&per_page=5`);
  const first = (Array.isArray(found) ? found : []).map(obj).sort((a, b) => Number(upper(b.state) === "OPEN") - Number(upper(a.state) === "OPEN"))[0];
  return first && typeof first.iid === "number" ? requestDetail(ctx, first.iid) : null;
}

async function requestDetail(ctx: Ctx, iid: number): Promise<Json> {
  const [{ json: detail }, approvals] = await Promise.all([
    call<Json>(ctx, `/merge_requests/${iid}`),
    call<Json>(ctx, `/merge_requests/${iid}/approvals`).then(r => obj(r.json)).catch(() => null),
  ]);
  const mr = obj(detail);
  const pipeline = obj(mr.head_pipeline ?? mr.pipeline);
  let checkRuns: Json[] = [];
  if (typeof pipeline.id === "number") {
    const { json: jobs } = await call<unknown[]>(ctx, `/pipelines/${pipeline.id}/jobs?per_page=100&include_retried=false`).catch(() => ({ json: [] as unknown[] }));
    checkRuns = (Array.isArray(jobs) ? jobs : []).map(obj).map(job => {
      const state = gitlabState(job.status, job.allow_failure === true);
      const url = safeLink(job.web_url);
      return { name: String(job.name ?? "Job").slice(0, 200), state, ...(job.stage ? { workflow: String(job.stage).slice(0, 200) } : {}), ...(url ? { url } : {}),
        ...(typeof job.duration === "number" ? { seconds: Math.round(job.duration) } : {}) };
    }).sort((a, b) => ORDER[a.state] - ORDER[b.state]).slice(0, 100);
  }
  const given = Array.isArray(approvals?.approved_by) ? approvals!.approved_by.length : 0;
  const left = typeof approvals?.approvals_left === "number" ? approvals.approvals_left : undefined;
  const required = typeof approvals?.approvals_required === "number" ? approvals.approvals_required : undefined;
  const reviewDecision = approvals?.approved === true && (left ?? 0) === 0 && (required ?? given) > 0 ? "APPROVED"
    : (left ?? 0) > 0 ? "REVIEW_REQUIRED" : undefined;
  const pipelineState = typeof pipeline.status === "string" ? gitlabState(pipeline.status) : null;
  const checks = checkRuns.length ? gitlabRollup(checkRuns.map(run => run.state as Order)) : pipelineState === "neutral" || pipelineState === "skipped" ? "passing" : pipelineState;
  const pipelineUrl = safeLink(pipeline.web_url);
  // Right after a push GitLab may still name the pipeline of the commit before.
  // A merged-result pipeline runs on a commit of its own, whose parent is the head.
  const ranOn = typeof pipeline.sha === "string" ? pipeline.sha : "";
  const checksCurrent = typeof pipeline.id !== "number" || (!!ranOn && (ranOn === mr.sha
    || await call<Json>(ctx, `/repository/commits/${encodeURIComponent(ranOn)}`).then(({ json }) => { const parents = obj(json).parent_ids; return Array.isArray(parents) && parents.includes(mr.sha); }).catch(() => false)));
  return { ...listed(mr), checks, checkRuns, fork: typeof mr.source_project_id !== "number" || mr.source_project_id !== mr.target_project_id, ...(checksCurrent ? {} : { checksCurrent: false }),
    ...(reviewDecision ? { reviewDecision } : {}),
    ...gitlabMergeState(mr.detailed_merge_status ?? mr.merge_status),
    ...(typeof pipeline.id === "number" ? { pipeline: { id: pipeline.id, state: pipelineState, ...(pipelineUrl ? { url: pipelineUrl } : {}) } } : {}),
    ...(given || required !== undefined ? { approvals: { given, ...(required !== undefined ? { required } : {}) } } : {}),
    ...(typeof mr.user_notes_count === "number" ? { comments: mr.user_notes_count } : {}),
    ...(mr.has_conflicts === true ? { conflicts: true } : {}) };
}

const DEVELOPER = 30; // GitLab's first access level that may push.

async function watchRequest(ctx: Ctx, iid: number, known?: string, seen?: WatchRequest["seen"]): Promise<WatchLook> {
  const mr = await requestDetail(ctx, iid);
  const state = mr.state === "OPEN" ? "open" : mr.state === "MERGED" ? "merged" : "closed";
  // A pipeline of the commit before says nothing about this one yet.
  const current = mr.checksCurrent !== false;
  const look: WatchLook = { state, url: String(mr.url ?? ""), base: String(mr.base ?? ""), headSha: String(mr.headSha ?? ""), updated: String(mr.updated ?? ""),
    checks: current ? mr.checks as WatchLook["checks"] : "pending", ...watchedChecks(current ? (mr.checkRuns as Json[]) : []), fork: mr.fork !== false, conflict: mr.conflicts === true ? true : watchedConflict(mr.mergeState) };
  if (state !== "open" || (known && known === look.updated)) return look;
  const notes: Json[] = [];
  for (let page = 1; page <= 5; page++) { // newest first
    const { json } = await call<unknown[]>(ctx, `/merge_requests/${iid}/notes?sort=desc&order_by=created_at&per_page=100&page=${page}`);
    const rows = (Array.isArray(json) ? json : []).map(obj);
    notes.push(...rows);
    if (rows.length < 100) break;
  }
  // GitLab tells a request for changes as a system note; its other system notes are bookkeeping.
  const changes = (note: Json) => note.system === true && /^requested changes/i.test(String(note.body ?? ""));
  const told = notes.filter(note => note.created_at && (note.system !== true || changes(note)));
  if (!told.length) { look.news = []; return look; }
  const viewer = ctx.account.user ?? String(obj((await hostJson<Json>(`${ctx.base}/user`, { token: ctx.token, scheme: ctx.oauth ? "bearer" : "private-token" })).json).username ?? "");
  const ids = new Map(told.map(note => [String(obj(note.author).username ?? ""), String(obj(note.author).id ?? "")]));
  look.news = await trustNews(told.map((note): WatchNews => {
    const author = String(obj(note.author).username ?? "");
    return { id: `n${note.id}`, kind: changes(note) ? "review" : "comment", author, at: String(note.created_at), own: !!viewer && author.toLowerCase() === viewer.toLowerCase(),
      trusted: obj(note.author).bot !== true && !/^(project|group)_\d+_bot/.test(author), ...(changes(note) ? { changes: true } : {}) };
  }), seen, async author => {
    const id = ids.get(author) ?? "";
    if (!/^\d+$/.test(id)) return false;
    return Number(obj((await call<Json>(ctx, `/members/all/${id}`).catch(notThere)).json).access_level) >= DEVELOPER;
  });
  return look;
}

async function pages(ctx: Ctx, path: string, most = 10): Promise<Json[]> {
  const all: Json[] = [];
  for (let page = 1; page <= most; page++) {
    const { json } = await call<unknown[]>(ctx, `${path}?per_page=100&page=${page}`), rows = (Array.isArray(json) ? json : []).map(obj);
    all.push(...rows);
    if (rows.length < 100) break;
  }
  return all;
}
const placeOf = (position: Json) => ({ path: String(position.new_path ?? position.old_path ?? ""), side: typeof position.new_line === "number" ? "new" as const : "old" as const, line: Number(position.new_line ?? position.old_line) || null });

async function reviewLook(ctx: Ctx, iid: number): Promise<ReviewLook> {
  const at = `/merge_requests/${iid}`, mr = obj((await call<Json>(ctx, at)).json), refs = obj(mr.diff_refs), headSha = String(mr.sha ?? ""), author = obj(mr.author);
  const [viewer, diffs, talks, approvals, reviewers] = await Promise.all([hostJson<Json>(`${ctx.base}/user`, { token: ctx.token, scheme: ctx.oauth ? "bearer" : "private-token" }).then(({ json }) => obj(json)), pages(ctx, `${at}/diffs`), pages(ctx, `${at}/discussions`),
    call<Json>(ctx, `${at}/approvals`).then(({ json }) => obj(json), () => ({}) as Json), call<unknown[]>(ctx, `${at}/reviewers`).then(({ json }) => (Array.isArray(json) ? json : []).map(obj), () => [] as Json[])]);
  const mine = (user: unknown) => !!viewer.id && String(obj(user).id ?? "") === String(viewer.id);
  const notes = talks.flatMap(talk => (Array.isArray(talk.notes) ? talk.notes : []).map(obj)).filter(note => note.system !== true);
  // An approval and a request for changes stand until they are taken back, not for one commit.
  const approved = (Array.isArray(approvals.approved_by) ? approvals.approved_by : []).some(row => mine(obj(row).user)), asked = reviewers.some(row => mine(row.user) && row.state === "requested_changes");
  return { number: iid, title: String(mr.title ?? ""), url: safeLink(mr.web_url) ?? "", author: String(author.username ?? ""), head: String(mr.source_branch ?? ""), base: String(mr.target_branch ?? ""),
    state: mr.state === "opened" ? "open" : mr.state === "merged" ? "merged" : "closed", headSha, account: String(viewer.username ?? ""), own: mine(author),
    files: diffs.map((row): ReviewFile => {
      const patch = String(row.diff ?? ""), lines = patch.split("\n"), old = row.renamed_file === true ? String(row.old_path ?? "") : "";
      return { path: String(row.new_path ?? ""), ...(old ? { oldPath: old } : {}), status: row.new_file === true ? "A" : row.deleted_file === true ? "D" : old ? "R" : "M",
        additions: lines.filter(line => line.startsWith("+")).length, deletions: lines.filter(line => line.startsWith("-")).length, ...(patch.startsWith("@@") ? { patch } : {}) };
    }), truncated: diffs.length >= 1000 || diffs.some(row => row.too_large === true || row.collapsed === true),
    remarks: notes.filter(note => note.position).map((note): ReviewRemark => { const place = placeOf(obj(note.position));
      return { id: `n${note.id}`, author: String(obj(note.author).username ?? ""), own: mine(note.author), at: String(note.created_at ?? ""), body: String(note.body ?? ""), ...place, line: obj(note.position).head_sha === headSha ? place.line : null }; }),
    said: notes.filter(note => !note.position && mine(note.author)).map(note => ({ id: `n${note.id}`, body: String(note.body ?? "") })),
    ...(asked ? { standing: "changes" } : approved ? { standing: "approve" } : {}), anchor: { baseSha: refs.base_sha, startSha: refs.start_sha } };
}

/** As GitLab does it itself: every comment as a draft, then all published together, then the approval. */
async function reviewSend(ctx: Ctx, iid: number, parts: ReviewParts, look: ReviewLook): Promise<void> {
  const at = `/merge_requests/${iid}`, waiting = await pages(ctx, `${at}/draft_notes`), missing = [...parts.notes];
  const others = waiting.filter(draft => {
    const place = placeOf(obj(draft.position)), index = missing.findIndex(note => note.path === place.path && note.side === place.side && note.line === place.line && note.body.trim() === String(draft.note ?? "").trim());
    if (index >= 0) missing.splice(index, 1);
    return index < 0;
  });
  // Publishing sends every draft of this account, also what was written in the browser.
  if (others.length) throw new HostApiError("failed", `GitLab keeps ${others.length === 1 ? "a comment" : `${others.length} comments`} of yours on this merge request that you have not sent yet. It would go out with this review: send or delete it on GitLab first.`);
  for (const note of missing) await call(ctx, `${at}/draft_notes`, { method: "POST", body: { note: note.body, position: { position_type: "text", base_sha: look.anchor?.baseSha, start_sha: look.anchor?.startSha, head_sha: look.headSha,
    old_path: note.oldPath ?? note.path, new_path: note.path, ...(note.side === "new" ? { new_line: note.line, ...(note.otherLine ? { old_line: note.otherLine } : {}) } : { old_line: note.line }) } } });
  const changes = parts.verdict === "changes" ? { reviewer_state: "requested_changes" } : {};
  if (parts.notes.length || parts.verdict === "changes") await call(ctx, `${at}/draft_notes/bulk_publish`, { method: "POST", body: { ...(parts.body && parts.notes.length ? { note: parts.body } : {}), ...changes } });
  if (parts.body && !parts.notes.length) await call(ctx, `${at}/notes`, { method: "POST", body: { body: parts.body } });
  if (parts.verdict === "approve") await call(ctx, `${at}/approve`, { method: "POST", body: { sha: look.headSha } });
}

function failed(error: unknown, domain: string): RequestList {
  if (error instanceof HostApiError) {
    const message = error.reason === "auth" ? `${error.message} ${SIGN_IN(domain)}` : error.message;
    return { available: false, reason: error.reason, message, pulls: [], current: null };
  }
  return { available: false, reason: "failed", message: error instanceof Error ? error.message : String(error), pulls: [], current: null };
}

/** gh's --fill: one commit gives the title and body; several give a title from
 * the branch and a body listing them. */
export async function fillFromCommits(root: string, baseRef: string, branch: string, fallbackRef?: string): Promise<{ title: string; body: string }> {
  // A base typed in the form may not be fetched here; the default branch then tells which commits are new.
  const read = (ref: string) => git(root, "log", "--reverse", "--format=%s%x1f%b%x1e", `${ref}..${branch}`);
  const raw = await read(baseRef).catch(() => fallbackRef ? read(fallbackRef) : "").catch(() => "");
  const commits = raw.split("\x1e").map(entry => entry.trim()).filter(Boolean).map(entry => { const [subject, body = ""] = entry.split("\x1f"); return { subject: subject.trim(), body: body.trim() }; });
  if (commits.length === 1) return { title: commits[0].subject, body: commits[0].body };
  const words = branch.replace(/^[^/]+\//, "").replace(/[-_]+/g, " ").trim();
  const title = words ? words[0].toUpperCase() + words.slice(1) : branch;
  return { title, body: commits.map(commit => `- ${commit.subject}`).join("\n") };
}

async function contextOrThrow(root: string, host: GitHost): Promise<Ctx> {
  const ctx = await context(root, host);
  if (!("base" in ctx)) throw new HostApiError(ctx.reason === "auth" ? "auth" : "failed", ctx.message ?? "GitLab is not reachable.");
  return ctx;
}

export const gitlab: GitHostProvider = {
  kind: "gitlab",
  name: hosts.gitlab.name,
  terms: MERGE_TERMS,
  supported: true,

  async list(root, branch, host) {
    const ctx = await context(root, host);
    if (!("base" in ctx)) return ctx;
    try {
      const [{ json }, current] = await Promise.all([
        call<unknown[]>(ctx, "/merge_requests?state=opened&order_by=updated_at&per_page=50"),
        currentRequest(ctx, branch),
      ]);
      return { available: true, pulls: (Array.isArray(json) ? json : []).map(obj).map(listed), current, account: ctx.account };
    } catch (error) { return failed(error, ctx.domain); }
  },

  async open(root, branch, draft, host, fields = {}) {
    const ctx = await context(root, host);
    if (!("base" in ctx)) return { ok: false, reason: ctx.reason, message: ctx.message };
    try {
      await call(ctx, `/repository/branches/${encodeURIComponent(branch)}`).catch(error => {
        if (error instanceof HostApiError && error.reason === "not-found") throw new HostApiError("not-found", `Push ${branch} to GitLab first, then open the merge request.`, 404);
        throw error;
      });
      const { json: project } = await call<Json>(ctx, "");
      const main = String(obj(project).default_branch ?? "main"), target = fields.base || main;
      const commits = await fillFromCommits(root, `${host.remote ?? "origin"}/${target}`, branch, `${host.remote ?? "origin"}/${main}`);
      const fill = { title: fields.title || commits.title, body: fields.body || commits.body };
      const title = draft && !/^draft:/i.test(fill.title) ? `Draft: ${fill.title}` : fill.title;
      try {
        const { json } = await call<Json>(ctx, "/merge_requests", { method: "POST", body: { source_branch: branch, target_branch: target, title, description: fill.body, remove_source_branch: true } });
        return { ok: true, url: safeLink(obj(json).web_url) ?? "", number: obj(json).iid as number, branch, draft };
      } catch (error) {
        if (error instanceof HostApiError && error.status === 409) {
          const { json } = await call<unknown[]>(ctx, `/merge_requests?source_branch=${encodeURIComponent(branch)}&state=opened&per_page=1`);
          const existing = (Array.isArray(json) ? json : []).map(obj)[0];
          if (existing) return { ok: true, url: safeLink(existing.web_url) ?? "", number: existing.iid as number, branch, existing: true };
        }
        throw error;
      }
    } catch (error) {
      const result = failed(error, ctx.domain);
      return { ok: false, reason: result.reason ?? "failed", message: result.message ?? "GitLab refused the merge request." };
    }
  },

  review: {
    look: async (root, request, host) => reviewLook(await contextOrThrow(root, host), request.number),
    send: async (root, request, parts, look, host) => reviewSend(await contextOrThrow(root, host), request.number, parts, look),
  },

  async watch(root, request, host) {
    const ctx = await context(root, host);
    if (!("base" in ctx)) throw new Error(String(ctx.message));
    return watchRequest(ctx, request.number, request.known, request.seen);
  },

  async merge(root, request: MergeRequest, host) {
    const ctx = await context(root, host);
    if (!("base" in ctx)) return { ok: false, reason: ctx.reason, message: ctx.message };
    try {
      // GitLab merges, or rebases, by the project's own merge method; squash is per request.
      const { json } = await call<Json>(ctx, `/merge_requests/${request.number}/merge`, { method: "PUT", body: {
        squash: request.method === "squash", ...(request.expectedHeadSha ? { sha: request.expectedHeadSha } : {}),
        // Sent either way when asked: the merge request was opened with remove_source_branch, so false must be said.
        ...(request.deleteBranch !== undefined ? { should_remove_source_branch: request.deleteBranch } : {}) } });
      const mr = obj(json);
      return { ok: true, number: request.number, method: request.method, state: upper(mr.state), ...(safeLink(mr.web_url) ? { url: safeLink(mr.web_url) } : {}) };
    } catch (error) {
      if (error instanceof HostApiError && [405, 406, 409, 422].includes(error.status)) {
        const why = error.status === 409 ? "The merge request has new commits since you looked; refresh and check them first." : error.message.replace(/^.*? answered \d+:? ?/, "") || "GitLab says it can't be merged yet.";
        return { ok: false, reason: "blocked", message: why };
      }
      const result = failed(error, ctx.domain);
      return { ok: false, reason: result.reason ?? "failed", message: result.message ?? "GitLab refused the merge." };
    }
  },

  async whoami(root, host, token, checkedApi) {
    if (!host.domain) throw new HostApiError("failed", "This repository has no GitLab remote.");
    const base = checkedApi ?? await apiRoot(root, host.domain, `https://${host.domain}/api/v4`);
    const { json } = await hostJson<Json>(`${base}/user`, { token, scheme: "private-token" });
    return { user: String(obj(json).username ?? "") };
  },
};
