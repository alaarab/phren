import { hostRedactor } from "./git-host-http.js";
import { enterprise } from "./git-enterprise.js";
import { address, hostChoice } from "./git-discovery.js";
import { configuredKind, currentAccount } from "./git-host-auth.js";
import hosts from "../../git-hosts.json" with { type: "json" };
import { execProbe as exec } from "./probe-processes.js";
import type { Json } from "./protocol.js";
import { git } from "./projects.js";
import { runCombined } from "./git-publish.js";
import { trustNews, watchedChecks, watchedConflict, type WatchLook, type WatchNews, type WatchRequest } from "./git-host-watch.js";
import type { ReviewFile, ReviewLook, ReviewParts, ReviewRequest, ReviewVerdict } from "./git-host-review.js";
import { gitboy } from "./git-host-gitboy.js";
import { gitlab } from "./git-host-gitlab.js";
import { mergeableWord, type ForgeItem } from "../forge/links.js";


/** Where a repository's pull or merge requests live. Phren supports three git
 * hosts: GitHub, GitLab and gitboy (self-hosted, any domain). The host is read
 * from the remote's URL; a self-hosted GitLab or gitboy is named by an
 * override, per remote or per domain, in git config:
 *
 *   git config remote.origin.phrenHost gitlab            # this repository's origin
 *   git config --global phren.git.example.com.host gitboy  # every repo on that domain
 *
 * Each host is a provider with one small interface: list the requests and
 * the checked-out branch's own with its checks, and open one. */

export { HOST_KINDS, kindFromDomain, parseRemoteUrl, type HostKind } from "./git-remote-url.js";
import { HOST_KINDS, kindFromDomain, parseRemoteUrl, type HostKind } from "./git-remote-url.js";

export type HostTerms = Pick<typeof hosts.github.request, "short" | "long" | "ref">;

export interface GitHost {
  kind: HostKind | null;
  /** The product name a link reads ("View on GitLab"), or "the git host". */
  name: string;
  /** The remote's domain and the repository's web address, when known. */
  domain: string | null;
  /** Actual token destination (including a configured API port), when resolved. */
  apiHost?: string | null;
  webUrl: string | null;
  remote: string | null;
  /** How the kind was found: from the URL, from an override, or not at all. */
  source: "url" | "remote-override" | "domain-override" | "none";
  terms: HostTerms;
  /** False when the remote has no supported provider. */
  supported: boolean;
}

export interface RequestList { available: boolean; reason?: string; message?: string; pulls: Json[]; current: Json | null;
  /** Where the token came from and who it signs in as, when the host says. */
  account?: { id?: string; source: string; user?: string };
  /** The hosted repository the requests were listed from, when the host's tool chose it (see `repository`). */
  repository?: string }

/** What a person typed for a new request. */
export interface RequestFields { title?: string; body?: string; base?: string }

export interface GitHostProvider {
  readonly kind: HostKind;
  readonly name: string;
  readonly terms: HostTerms;
  readonly supported: boolean;
  /** Open requests and the checked-out branch's own (any state) with its checks. */
  list(root: string, branch: string, host: GitHost): Promise<RequestList>;
  /** Open a request from `branch` into the default branch, titled from its commits. */
  /** Title, body and base come from `fields` where given, else from the commits and the host's default branch. */
  open(root: string, branch: string, draft: boolean, host: GitHost, fields?: RequestFields): Promise<Json>;
  /** Merge request `number`, only while its head is still `expectedHeadSha`
   * when one is given. The host's own refusal (checks, approvals, conflicts)
   * comes back as `{ ok: false, reason: "blocked", message }`. */
  merge(root: string, request: MergeRequest, host: GitHost): Promise<Json>;
  /** The hosted repository `list` and `merge` act on, as a URL or `domain/owner/repo`, when the host's own
   * tool picks it rather than the remote (gh prefers an `upstream` or its `repo set-default`). Without it,
   * the remote's `webUrl` is that repository. Null when it cannot be told. */
  repository?(root: string, host: GitHost): Promise<string | null>;
  /** One pull request or issue by number, now: state, title, and for a pull
   * request its checks and mergeability. Throws when the host can't say. */
  item?(root: string, kind: "pull" | "issue", number: number, host: GitHost): Promise<ForgeItem>;
  /** One open request as Watch needs it (pull-watch.ts): its checks, whether it
   * conflicts, and who reviewed or commented. Throws when the host can't say. */
  watch?(root: string, request: WatchRequest, host: GitHost): Promise<WatchLook>;
  /** Read one request for a review, and send what a person wrote about it (request-review.ts). `send` throws
   * when the host refuses or stops answering; what arrived is then read from the request. */
  review?: { look(root: string, request: ReviewRequest, host: GitHost): Promise<ReviewLook>;
    send(root: string, request: ReviewRequest, parts: ReviewParts, look: ReviewLook, host: GitHost): Promise<void> };
  /** The newest pull requests (any state) with their head branch and body, for
   * finding the ones that name a task. Throws when the host can't say. */
  recent?(root: string, host: GitHost): Promise<RecentPull[]>;
  /** Who a token signs in as, for Connect; HTTP hosts only. A gitboy agent
   * token also reports the agent identity the host attached to it. */
  whoami?(root: string, host: GitHost, token: string, api?: string): Promise<{ user: string; agent?: { name?: string; repo_ids?: unknown[]; expires_at?: string }; agent_token?: { name?: string; repo_ids?: unknown[]; expires_at?: string } }>;
}

export interface RecentPull { number: number; url: string; state: "open" | "merged" | "closed"; head: string; body: string; repository?: string }

export type MergeMethod = "merge" | "squash" | "rebase";
export interface MergeRequest { number: number; method: MergeMethod; expectedHeadSha?: string; deleteBranch?: boolean;
  /** `domain/owner/repo` checked against the reviewed card: the merge acts there and nowhere else. */
  repository?: string }

const PULL_TERMS: HostTerms = hosts.github.request;


function asKind(value: string): HostKind | null {
  const v = value.trim().toLowerCase();
  return (HOST_KINDS as readonly string[]).includes(v) ? v as HostKind : null;
}

async function config(root: string, key: string): Promise<string> {
  return (await git(root, "config", "--get", key).catch(() => "")).trim();
}

/** The remote a branch's requests belong to: its upstream's, else origin,
 * else the only remote. */
async function remoteFor(root: string, branch: string): Promise<string | null> {
  const remotes = (await git(root, "remote").catch(() => "")).split("\n").map(line => line.trim()).filter(Boolean);
  const upstream = branch ? await config(root, `branch.${branch}.remote`) : "";
  if (upstream && remotes.includes(upstream)) return upstream;
  if (remotes.includes("origin")) return "origin";
  return remotes[0] ?? null;
}

/** Which host a repository's remote is on, overrides first. */
export async function detectHost(root: string, branch: string): Promise<GitHost> {
  const remote = await remoteFor(root, branch);
  const url = remote ? await config(root, `remote.${remote}.url`) : "";
  let parsed = url ? parseRemoteUrl(url) : null;
  if (parsed) {
    try { parsed.domain = address(parsed.domain); } catch { parsed = null; }
  }
  // Main stripped HTTPS ports. Respect an existing bare-host HTTP login
  // without ever forwarding its token to the port supplied by a checkout.
  if (parsed?.domain.includes(":") && !await hostChoice(parsed.domain) && !await configuredKind(parsed.domain)) {
    const bare = parsed.domain.split(":")[0];
    const legacy = await configuredKind(bare, true);
    if (legacy === "gitlab" || legacy === "gitboy") parsed.domain = bare;
  }
  const choice = parsed && await hostChoice(parsed.domain);
  let kind: HostKind | null = null;
  let source: GitHost["source"] = "none";
  const remoteOverride = remote ? asKind(await config(root, `remote.${remote}.phrenHost`)) : null;
  const domainOverride = parsed ? asKind(await config(root, `phren.${parsed.domain}.host`)) : null;
  if (remoteOverride) { kind = remoteOverride; source = "remote-override"; }
  else if (domainOverride) { kind = domainOverride; source = "domain-override"; }
  else if (choice && choice !== "later") { kind = choice; source = "domain-override"; }
  else if (!choice && parsed && ["github.com", "gitlab.com"].includes(parsed.domain)) {
    kind = kindFromDomain(parsed.domain); source = "url";
  } else if (parsed && !choice) {
    // A domain-specific credential is an existing explicit configuration.
    kind = await configuredKind(parsed.domain);
    if (kind) source = "domain-override";
  }
  return hostInfo(kind, { domain: parsed?.domain ?? null, webUrl: parsed ? `https://${parsed.domain}/${parsed.path}` : null, remote, source });
}

export function hostInfo(kind: HostKind | null, where: Pick<GitHost, "domain" | "webUrl" | "remote" | "source">): GitHost {
  const provider = kind ? PROVIDERS[kind] : null;
  return { kind, name: provider?.name ?? "the git host", ...where, terms: provider?.terms ?? PULL_TERMS, supported: provider?.supported ?? false };
}

export function providerFor(host: GitHost): GitHostProvider | null {
  return host.kind ? PROVIDERS[host.kind] : null;
}

/** Why there is no list: an unknown host says how to name it. */
export function unknownHost(host: GitHost): RequestList {
  const domain = host.domain ? ` ${host.domain}` : "";
  return { available: false, reason: "unknown-host", pulls: [], current: null,
    message: host.remote
      ? `Phren cannot tell which git host${domain} is. Name it with: git config remote.${host.remote}.phrenHost github|gitlab|gitboy`
      : "This repository has no remote, so it has no pull or merge requests." };
}

// ---------------------------------------------------------------- GitHub

/** A check rollup as one word: any failure fails, anything unfinished is
 * pending, and only finished successes (or skips) pass. No checks is null. */
export function checkRollup(items: unknown): "passing" | "failing" | "pending" | null {
  if (!Array.isArray(items) || !items.length) return null;
  let pending = false;
  for (const raw of items) {
    const item = raw && typeof raw === "object" ? raw as Json : {};
    const conclusion = String(item.conclusion ?? "").toUpperCase(), state = String(item.state ?? "").toUpperCase();
    const status = String(item.status ?? "").toUpperCase();
    if (["FAILURE", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STARTUP_FAILURE"].includes(conclusion) || ["FAILURE", "ERROR"].includes(state)) return "failing";
    // A commit status has a state; a check run has a status and, once
    // completed, a conclusion.
    if (state && !status) { if (state !== "SUCCESS") pending = true; }
    else if (status !== "COMPLETED") pending = true;
  }
  return pending ? "pending" : "passing";
}

/** Each check as clients list it: a name, the workflow that ran it, one state
 * word and its page. Check runs and commit statuses read alike; failing
 * first, then pending, then the rest, at most 100. */
export function checkRuns(items: unknown): Json[] {
  if (!Array.isArray(items)) return [];
  const order = { failing: 0, pending: 1, passing: 2, skipped: 3, neutral: 4 } as const;
  const runs = items.map(raw => {
    const item = raw && typeof raw === "object" ? raw as Json : {};
    const conclusion = String(item.conclusion ?? "").toUpperCase(), state = String(item.state ?? "").toUpperCase();
    const status = String(item.status ?? "").toUpperCase();
    let word: keyof typeof order;
    if (["FAILURE", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STARTUP_FAILURE"].includes(conclusion) || ["FAILURE", "ERROR"].includes(state)) word = "failing";
    else if (state && !status) word = state === "SUCCESS" ? "passing" : "pending";
    else if (status !== "COMPLETED") word = "pending";
    else if (conclusion === "SKIPPED") word = "skipped";
    else if (conclusion === "NEUTRAL" || conclusion === "STALE") word = "neutral";
    else word = "passing";
    const name = String(item.name ?? item.context ?? "").slice(0, 200) || "Check";
    const workflow = typeof item.workflowName === "string" && item.workflowName ? item.workflowName.slice(0, 200) : undefined;
    const url = String(item.detailsUrl ?? item.targetUrl ?? "");
    return { name, state: word, ...(workflow ? { workflow } : {}), ...(/^https:\/\//.test(url) ? { url: url.slice(0, 2048) } : {}) };
  });
  return runs.sort((a, b) => order[a.state] - order[b.state]).slice(0, 100);
}

/** gh never prompts, never nags about updates, and talks to the remote's own
 * domain (a GitHub Enterprise server as much as the public one). An Enterprise
 * key in the environment belongs to the server GH_HOST names there. */
export function ghEnv(host: Pick<GitHost, "domain">): NodeJS.ProcessEnv {
  const selected = currentAccount.getStore();
  const own = !selected && !!host.domain && process.env.GH_HOST?.trim().toLowerCase() === host.domain;
  const env: NodeJS.ProcessEnv = own ? { ...process.env } : Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(GH|GITHUB)_ENTERPRISE_TOKEN$/i.test(name)));
  if (host.domain !== "github.com") { delete env.GH_TOKEN; delete env.GITHUB_TOKEN; }
  if (selected) {
    if (selected.kind !== "github" || selected.domain !== host.domain) throw new Error("Account changed.");
    if (selected.token) env[host.domain === "github.com" ? "GH_TOKEN" : "GH_ENTERPRISE_TOKEN"] = selected.token;
  }
  return { ...env, GIT_CONFIG_NOSYSTEM: "1", GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1", NO_COLOR: "1", ...(host.domain ? { GH_HOST: host.domain } : {}) };
}

const PULL_URL = /https:\/\/[^\s"'<>]+\/pull\/\d+/;

/** `owner/repo` on github.com, `host/owner/repo` on GitHub Enterprise: what gh's --repo takes. */
function ghRepo(host: GitHost): string {
  const repo = host.webUrl?.replace(/^https?:\/\/[^/]+\//, "") ?? "";
  if (!host.domain || repo.split("/").length !== 2) throw new Error("No GitHub repository of the form owner/repo.");
  return host.domain === "github.com" ? repo : `${host.domain}/${repo}`;
}
/** gh for one named repository, whatever the folder's own remote is. */
function githubCaller(root: string, repository: string, host: GitHost) {
  const run = async (args: string[], input?: string) => (await exec("gh", args, { cwd: root, timeout: 30_000, maxBuffer: 33_554_432, env: ghEnv(host), ...(input === undefined ? {} : { input }) })).stdout;
  return { slug: repository.split("/").slice(-2).join("/"), run, async post(route: string, body: Json) {
    try { await run(["api", "-X", "POST", route, "--input", "-"], JSON.stringify(body)); }
    catch (error) {
      const said = String((error as { stderr?: unknown }).stderr ?? "").trim();
      throw said ? new Error(said.slice(0, 500)) : error;
    }
  } };
}
const ghState = (value: unknown): ForgeItem["state"] => String(value).toUpperCase() === "MERGED" ? "merged" : String(value).toUpperCase() === "OPEN" ? "open" : "closed";

const github: GitHostProvider = {
  kind: "github",
  name: hosts.github.name,
  terms: PULL_TERMS,
  supported: true,

  async list(root, branch, host) {
    const api = enterprise(host);
    const run = (args: string[]) => exec("gh", args, { cwd: root, timeout: 15_000, maxBuffer: 4_194_304, env: ghEnv(host) });
    const current = async (): Promise<Json | null> => {
      if (!branch) return null;
      try {
        const { stdout } = await run(["pr", "view", "--json", "number,title,url,state,isDraft,headRefName,headRefOid,baseRefName,statusCheckRollup,reviewDecision,mergeStateStatus,author,updatedAt"]);
        const pull = JSON.parse(stdout || "null");
        // gh falls back to another head's pull request; only this branch's counts.
        if (!pull || typeof pull !== "object" || typeof pull.number !== "number" || pull.headRefName !== branch) return null;
        return { number: pull.number, title: String(pull.title ?? ""), url: String(pull.url ?? ""), head: branch,
          base: String(pull.baseRefName ?? ""), draft: pull.isDraft === true, state: String(pull.state ?? ""), checks: checkRollup(pull.statusCheckRollup),
          checkRuns: checkRuns(pull.statusCheckRollup),
          ...(typeof pull.reviewDecision === "string" && pull.reviewDecision ? { reviewDecision: pull.reviewDecision } : {}),
          ...(typeof pull.mergeStateStatus === "string" && pull.mergeStateStatus ? { mergeState: pull.mergeStateStatus } : {}),
          ...(typeof pull.headRefOid === "string" && pull.headRefOid ? { headSha: pull.headRefOid } : {}),
          ...(pull.author && typeof pull.author === "object" && typeof pull.author.login === "string" ? { author: pull.author.login } : {}),
          ...(typeof pull.updatedAt === "string" ? { updated: pull.updatedAt } : {}) };
      } catch { return null; }
    };
    try {
      const [{ stdout }, mine] = await Promise.all([
        run(["pr", "list", "--json", "number,title,headRefName,headRefOid,baseRefName,author,url,isDraft,state,updatedAt", "--limit", "50"]),
        current(),
      ]);
      const parsed = JSON.parse(stdout || "[]");
      const pulls = (Array.isArray(parsed) ? parsed : []).map((pull: Json) => {
        const author = pull.author && typeof pull.author === "object" ? pull.author as Json : {};
        return { number: pull.number, title: pull.title, head: pull.headRefName, base: pull.baseRefName,
          ...(typeof pull.headRefOid === "string" && pull.headRefOid ? { headSha: pull.headRefOid } : {}),
          author: String(author.login ?? author.name ?? ""), url: pull.url, draft: pull.isDraft === true, state: pull.state, updated: pull.updatedAt };
      });
      // gh picked the repository itself; its pull request URLs name it, without asking gh again.
      const listed = [mine, ...pulls].map(pull => /^(https:\/\/[^\s?#]+?)\/pull\/\d+$/.exec(String(pull?.url ?? ""))?.[1]).find(Boolean);
      return { available: true, pulls, current: mine, ...(listed ? { repository: listed } : {}) };
    } catch (error) {
      const failure = error as { code?: string; stderr?: string };
      if (api && failure.code === "ENOENT") return api.list(branch);
      const message = hostRedactor(currentAccount.getStore()?.token)(failure.stderr ?? "").trim().slice(0, 1000);
      if (failure.code === "ENOENT") return { available: false, reason: "missing", message: "Install the GitHub CLI (gh) on this computer.", pulls: [], current: null };
      if (/rate limit|too many requests/i.test(message) || !/auth login|not logged in|bad credentials|repository .*not found|could not resolve to a repository|HTTP (401|403|404)/i.test(message)) {
        return { available: false, reason: "failed", message: message || "Could not list requests.", pulls: [], current: null };
      }
      return { available: false, reason: "auth", message: "The GitHub CLI (gh) is missing or not signed in on this computer. Install it, then run gh auth login there.", pulls: [], current: null };
    }
  },

  async open(root, branch, draft, host, fields = {}) {
    const api = enterprise(host);
    const env = ghEnv(host);
    const run = (args: string[], timeout: number) => runCombined("gh", args, root, timeout, env);
    const version = await run(["--version"], 10_000);
    if (version.missing && api) return api.open(root, branch, draft);
    if (version.missing || version.code !== 0) {
      return { ok: false, reason: "missing", message: "The GitHub CLI (gh) is not installed on this computer. Install it, then run gh auth login there." };
    }
    if (!currentAccount.getStore() && (await run(["auth", "status", ...(host.domain ? ["--hostname", host.domain] : [])], 15_000)).code !== 0) {
      return { ok: false, reason: "auth", message: "The GitHub CLI is not signed in on this computer. Run gh auth login there." };
    }
    const result = await run(["pr", "create", "--fill", "--head", branch, ...(draft ? ["--draft"] : []),
      // Typed values win over --fill. One argument each, so a leading dash stays text.
      ...(fields.title ? [`--title=${fields.title}`] : []), ...(fields.body ? [`--body=${fields.body}`] : []), ...(fields.base ? [`--base=${fields.base}`] : [])], 60_000);
    result.output = hostRedactor(currentAccount.getStore()?.token)(result.output);
    if (/must first push the current branch/i.test(result.output)) return { ok: false, reason: "failed", message: "Push the current branch first." };
    const url = PULL_URL.exec(result.output)?.[0];
    if (result.code === 0 && url) return { ok: true, url, branch, draft };
    if (url && /already exists/i.test(result.output)) return { ok: true, url, branch, existing: true };
    const output = result.timedOut ? (result.output + "\n[gh did not finish within 60 seconds]").trim() : result.output || "gh pr create failed.";
    return { ok: false, reason: "failed", output, message: output };
  },

  async merge(root, request, host) {
    const api = enterprise(host);
    // No --delete-branch: gh would also delete and leave the local branch,
    // which may be an agent's checkout.
    // A checked repository is named, so gh cannot resolve another one between the check and the merge.
    const args = ["pr", "merge", String(request.number), `--${request.method}`,
      ...(request.expectedHeadSha ? ["--match-head-commit", request.expectedHeadSha] : []),
      ...(request.repository ? ["--repo", request.repository] : [])];
    const result = await runCombined("gh", args, root, 60_000, ghEnv(host));
    if (result.missing && api) return api.merge(request);
    if (result.missing) return { ok: false, reason: "missing", message: "The GitHub CLI (gh) is not installed on this computer." };
    if (result.code === 0) return { ok: true, number: request.number, method: request.method };
    const output = hostRedactor(currentAccount.getStore()?.token)(result.output).trim().slice(0, 1000);
    if (/not mergeable|required status|review|protected|blocked|head branch was modified|match-head-commit|conflict/i.test(output)) return { ok: false, reason: "blocked", message: output };
    if (/auth|login|401|403/i.test(output)) return { ok: false, reason: "auth", message: output || "The GitHub CLI is not signed in on this computer, or the account can't merge here. Run gh auth login there." };
    return { ok: false, reason: "failed", message: output || "gh pr merge failed." };
  },

  async item(root, kind, number, host) {
    const fields = kind === "pull" ? "number,state,isDraft,title,headRefName,mergedAt,closedAt,statusCheckRollup,mergeStateStatus" : "number,state,title,closedAt";
    const { stdout } = await exec("gh", [kind === "pull" ? "pr" : "issue", "view", String(number), "--repo", ghRepo(host), "--json", fields],
      { cwd: root, timeout: 15_000, maxBuffer: 4_194_304, env: ghEnv(host) });
    const value = JSON.parse(stdout || "null") as Json | null;
    if (!value || value.number !== number) throw new Error(`gh did not return ${kind} ${number}.`);
    const state = ghState(value.state), draft = value.isDraft === true;
    return { state, ...(typeof value.title === "string" ? { title: value.title.slice(0, 300) } : {}),
      ...(typeof value.closedAt === "string" && value.closedAt ? { closedAt: value.closedAt } : {}),
      ...(kind === "pull" ? { draft, checks: checkRollup(value.statusCheckRollup),
        ...(state === "open" ? { mergeable: mergeableWord(value.mergeStateStatus, draft) } : {}),
        ...(typeof value.headRefName === "string" ? { head: value.headRefName } : {}),
        ...(typeof value.mergedAt === "string" && value.mergedAt ? { mergedAt: value.mergedAt } : {}) } : {}) };
  },

  async watch(root, request, host) {
    const repo = request.repository.replace(/^github\.com\//, ""), slug = repo.split("/").slice(-2).join("/");
    const gh = async (args: string[]) => (await exec("gh", args, { cwd: root, timeout: 15_000, maxBuffer: 4_194_304, env: ghEnv(host) })).stdout;
    const value = JSON.parse(await gh(["pr", "view", String(request.number), "--repo", repo, "--json", "number,url,state,headRefOid,baseRefName,isCrossRepository,statusCheckRollup,mergeStateStatus,updatedAt"]) || "null") as Json | null;
    if (!value || value.number !== request.number) throw new Error(`gh did not return pull ${request.number}.`);
    const updated = String(value.updatedAt ?? "");
    const look: WatchLook = { state: ghState(value.state), url: String(value.url ?? ""), base: String(value.baseRefName ?? ""), headSha: String(value.headRefOid ?? ""), updated,
      checks: checkRollup(value.statusCheckRollup) as WatchLook["checks"], ...watchedChecks(checkRuns(value.statusCheckRollup)), fork: value.isCrossRepository !== false, conflict: watchedConflict(value.mergeStateStatus) };
    if (look.state !== "open" || (request.known && request.known === updated)) return look;
    // The texts are not asked for: a line per row, only who, when and what kind.
    const rows = async (route: string, at: string, extra = "") => (await gh(["api", "--paginate", `repos/${slug}/${route}?per_page=100`, "--jq",
      `.[] | {id, at: .${at}, who: .user.login, bot: (.user.type == "Bot")${extra}} | tojson`])).split("\n").filter(Boolean).map(line => JSON.parse(line) as Json);
    const [viewer, reviews, comments, lines] = await Promise.all([
      gh(["api", "user", "--jq", ".login"]).then(text => text.trim().toLowerCase()),
      rows(`pulls/${request.number}/reviews`, "submitted_at", ", state, said: ((.body // \"\") != \"\")"),
      rows(`issues/${request.number}/comments`, "created_at"), rows(`pulls/${request.number}/comments`, "created_at", ", review: .pull_request_review_id")]);
    const news = (kind: WatchNews["kind"], prefix: string, row: Json): WatchNews => ({ id: `${prefix}${row.id}`, kind, author: String(row.who ?? ""), at: String(row.at ?? ""),
      own: !!viewer && String(row.who ?? "").toLowerCase() === viewer, trusted: row.bot !== true,
      ...(row.state === "CHANGES_REQUESTED" ? { changes: true } : {}) });
    const sentAt = new Map(reviews.map(row => [row.id, row.at]));
    // An approval asks for nothing, and a review without words of its own is the frame around its line comments.
    const told = [...reviews.filter(row => row.at && (row.state === "CHANGES_REQUESTED" || (row.state === "COMMENTED" && row.said === true))).map(row => news("review", "r", row)),
      ...comments.map(row => news("comment", "c", row)),
      // A line comment carries the time it was drafted; what counts is when its review was sent.
      // One whose review is not in this answer yet comes with the next look.
      ...lines.map(row => row.review ? { ...row, at: sentAt.get(row.review) } : row).filter(row => row.at).map(row => news("comment", "l", row))];
    // `author_association` also names people who may only read, so each author's right is asked for.
    look.news = await trustNews(told, request.seen, async author => {
      try { return ["admin", "write"].includes((await gh(["api", `repos/${slug}/collaborators/${encodeURIComponent(author)}/permission`, "--jq", ".permission"])).trim()); }
      catch (error) {
        const said = String((error as { stderr?: unknown }).stderr ?? "");
        if (/HTTP 40[34]/.test(said) && !/rate limit/i.test(said)) return false;
        throw error;
      }
    });
    return look;
  },

  review: {
    async look(root, request, host) {
      const gh = githubCaller(root, request.repository, host);
      const lines = async (route: string, filter: string) => (await gh.run(["api", "--paginate", `repos/${gh.slug}/${route}?per_page=100`, "--jq", `.[] | ${filter} | tojson`])).split("\n").filter(Boolean).map(line => JSON.parse(line) as Json);
      const pull = JSON.parse(await gh.run(["api", `repos/${gh.slug}/pulls/${request.number}`])) as Json, at = (value: unknown) => (value ?? {}) as Json;
      const [account, files, remarks, reviews] = await Promise.all([gh.run(["api", "user", "--jq", ".login"]).then(text => text.trim()),
        lines(`pulls/${request.number}/files`, "{path: .filename, oldPath: .previous_filename, status, additions, deletions, patch}"),
        lines(`pulls/${request.number}/comments`, "{id, author: .user.login, at: .created_at, body, path, side, line}"),
        lines(`pulls/${request.number}/reviews`, "select(.submitted_at) | {id, author: .user.login, body, state, sha: .commit_id}")]);
      const viewer = account.toLowerCase(), mine = (row: Json) => !!viewer && String(row.author ?? "").toLowerCase() === viewer, headSha = String(at(pull.head).sha ?? "");
      const verdict = (state: unknown): ReviewVerdict | undefined => state === "APPROVED" ? "approve" : state === "CHANGES_REQUESTED" ? "changes" : undefined;
      const said = reviews.filter(mine), last = said.filter(row => verdict(row.state) || row.state === "DISMISSED").at(-1), standing = last?.sha === headSha ? verdict(last.state) : undefined;
      return { number: request.number, title: String(pull.title ?? ""), url: String(pull.html_url ?? ""), author: String(at(pull.user).login ?? ""), head: String(at(pull.head).ref ?? ""), base: String(at(pull.base).ref ?? ""),
        state: pull.merged_at ? "merged" : pull.state === "open" ? "open" : "closed", headSha, account, own: !!viewer && String(at(pull.user).login ?? "").toLowerCase() === viewer, changesNeedWords: true,
        files: files.map((row): ReviewFile => ({ path: String(row.path), ...(row.oldPath ? { oldPath: String(row.oldPath) } : {}), status: row.status === "added" ? "A" : row.status === "removed" ? "D" : row.status === "renamed" ? "R" : "M",
          additions: Number(row.additions) || 0, deletions: Number(row.deletions) || 0, ...(typeof row.patch === "string" ? { patch: row.patch } : {}) })), truncated: Number(pull.changed_files) > files.length,
        remarks: remarks.map(row => ({ id: `l${row.id}`, author: String(row.author ?? ""), own: mine(row), at: String(row.at ?? ""), body: String(row.body ?? ""), path: String(row.path ?? ""), side: row.side === "LEFT" ? "old" : "new", line: typeof row.line === "number" ? row.line : null })),
        said: said.map(row => ({ id: `r${row.id}`, body: String(row.body ?? ""), ...(verdict(row.state) ? { verdict: verdict(row.state) } : {}), ...(row.sha ? { headSha: String(row.sha) } : {}) })), ...(standing && standing !== "comment" ? { standing } : {}) };
    },
    /** One call carries the whole review, pinned to the commit that was read. */
    async send(root, request, parts, look, host) {
      const gh = githubCaller(root, request.repository, host), event = parts.verdict === "approve" ? "APPROVE" : parts.verdict === "changes" ? "REQUEST_CHANGES" : "COMMENT";
      await gh.post(`repos/${gh.slug}/pulls/${request.number}/reviews`, { commit_id: look.headSha, event, body: parts.body ?? "",
        comments: parts.notes.map(note => ({ path: note.path, side: note.side === "old" ? "LEFT" : "RIGHT", line: note.line, body: note.body })) });
    },
  },

  async recent(root, host) {
    // In the checkout, as list() does: gh picks the repository (a fork's upstream), not origin.
    const { stdout } = await exec("gh", ["pr", "list", "--state", "all", "--limit", "40", "--json", "number,url,state,headRefName,body"],
      { cwd: root, timeout: 20_000, maxBuffer: 8_388_608, env: ghEnv(host) });
    const parsed = JSON.parse(stdout || "[]");
    return (Array.isArray(parsed) ? parsed : []).filter((pull: Json) => typeof pull.number === "number" && typeof pull.url === "string")
      .map((pull: Json) => ({ number: pull.number as number, url: String(pull.url), state: ghState(pull.state), head: String(pull.headRefName ?? ""), body: String(pull.body ?? "").slice(0, 65_536) }));
  },

  async repository(root, host) {
    // The repository gh's own pr commands resolve here, which for a fork is usually its upstream.
    try {
      const { stdout } = await exec("gh", ["repo", "view", "--json", "url", "--jq", ".url"], { cwd: root, timeout: 15_000, maxBuffer: 65_536, env: ghEnv(host) });
      return stdout.trim() || null;
    } catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT" && enterprise(host) ? host.webUrl : null; }
  },
};

export const PROVIDERS: Record<HostKind, GitHostProvider> = { github, gitlab, gitboy };
