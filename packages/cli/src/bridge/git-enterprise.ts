import { currentAccount } from "./git-host-auth.js";
import { HostApiError, hostJson, safeLink } from "./git-host-http.js";
import { fillFromCommits } from "./git-host-gitlab.js";
import type { GitHost, MergeRequest, RequestList } from "./git-hosts.js";
import type { Json } from "./protocol.js";

/** Enterprise fallback only when gh is absent. Never replay a failed gh
 * operation here: a mutation may already have reached the server. */
export function enterprise(host: GitHost) {
  const account = currentAccount.getStore();
  if (host.kind !== "github" || !host.domain || host.domain === "github.com" || !account?.token) return;
  const repo = host.webUrl?.split("/").slice(3).join("/");
  if (!repo || !/^[\w.-]+\/[\w.-]+$/.test(repo) || account.kind !== host.kind || account.domain !== host.domain) {
    throw new HostApiError("failed", "Invalid repository.");
  }
  const base = account.origin + "/api/v3/repos/" + repo;
  const call = async <T>(suffix: string, method: "GET" | "PUT" | "POST" = "GET", body?: Json) =>
    (await hostJson<T>(base + suffix, { token: account.token, scheme: "bearer", method, body })).json;
  const failure = (error: unknown) => ({
    reason: error instanceof HostApiError ? error.reason : "failed", message: error instanceof HostApiError ? error.message : "Could not complete this request on the host.",
  });
  function pull(row: Json) {
    return { number: row.number, title: row.title, url: safeLink(row.html_url), head: (row.head as Json)?.ref,
      headSha: (row.head as Json)?.sha, base: (row.base as Json)?.ref, author: (row.user as Json)?.login,
      state: row.merged_at ? "MERGED" : String(row.state).toUpperCase(), draft: !!row.draft, updated: row.updated_at };
  }
  return {
    async list(branch: string): Promise<RequestList> {
      try {
        const pulls = (await call<Json[]>("/pulls?state=open&per_page=50")).map(pull);
        const current = pulls.find(item => item.head === branch) ?? null;
        if (current?.headSha) {
          const status = await call<Json>("/commits/" + encodeURIComponent(String(current.headSha)) + "/status").catch(() => null);
          if (status?.total_count) Object.assign(current, { checks: status.state === "success" ? "passing" : status.state === "pending" ? "pending" : "failing" });
        }
        return { available: true, pulls, current };
      } catch (error) { return { available: false, pulls: [], current: null, ...failure(error) }; }
    },
    async open(root: string, branch: string, draft: boolean) {
      try {
        const target = (await call<Json>("")).default_branch;
        if (typeof target !== "string" || !target) throw new Error();
        const fill = await fillFromCommits(root, (host.remote || "origin") + "/" + target, branch);
        const created = await call<Json>("/pulls", "POST", { head: branch, base: target, draft, ...fill });
        return { ok: true, branch, draft, number: created.number, url: safeLink(created.html_url) };
      } catch (error) { return { ok: false, ...failure(error) }; }
    },
    async merge(request: MergeRequest) {
      try {
        const result = await call<Json>("/pulls/" + request.number + "/merge", "PUT", { merge_method: request.method, sha: request.expectedHeadSha });
        return result.merged === true ? { ok: true, number: request.number, method: request.method } : { ok: false, reason: "blocked", message: result.message };
      } catch (error) { return { ok: false, ...failure(error) }; }
    },
  };
}
