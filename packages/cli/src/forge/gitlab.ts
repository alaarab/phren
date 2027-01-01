import { resolveHostToken } from "../bridge/git-host-auth.js";
import { apiRoot, HostApiError, type HostRequest, hostJson } from "../bridge/git-host-http.js";
import type { Json } from "../bridge/protocol.js";
import { forgeFailure, ForgeError } from "./errors.js";
import { issueProvider, issueUrl, record, records } from "./provider.js";

export const gitlabIssues = issueProvider("gitlab", async ({ domain, path, repo }) => {
  const api = await apiRoot(process.cwd(), domain, `https://${domain}/api/v4`);
  const credentials = await resolveHostToken("gitlab", domain, { origin: new URL(api).origin });
  if (!credentials) throw new ForgeError("auth", `Sign in with glab or set GITLAB_HOST and GITLAB_TOKEN for ${domain}.`);
  const { token, oauth } = credentials;
  const base = `/projects/${encodeURIComponent(path)}`;
  const issues = `${base}/issues`;
  const item = (number: number) => `${issues}/${number}`;
  async function call(endpoint: string, method: HostRequest["method"] = "GET", body?: Json) {
    try {
      return (await hostJson(api + endpoint, { token, scheme: oauth ? "bearer" : "private-token", method, body })).json;
    } catch (error) {
      throw forgeFailure(error instanceof HostApiError ? error.status : 0);
    }
  }

  // Edits use numeric IDs. Keep the IDs from the issue read so release
  // can retain other assignees without an extra user search.
  const ids = new Map<string, number>();
  function remember(user: Json) {
    if (typeof user.username !== "string" || typeof user.id !== "number") throw forgeFailure(0);
    ids.set(user.username, user.id);
    return user.username;
  }
  function issue(value: unknown): Json {
    const row = record(value);
    if (row.assignees) records(row.assignees).forEach(remember);
    return { ...row, number: row.iid, body: row.description, state: row.state === "opened" ? "open" : row.state };
  }

  return {
    async isPrivate() { return ["private", "internal"].includes(String(record(await call(base)).visibility)); },
    async *pages(state) {
      const params = new URLSearchParams({ state: state === "open" ? "opened" : state, order_by: "updated_at", sort: "desc", per_page: "100" });
      for (let page = 1; page <= 5; page++) {
        const rows = records(await call(`${issues}?${params}&page=${page}`));
        yield rows.map(issue);
        if (rows.length < 100) return;
      }
    },
    async get(number) {
      return issue(await call(item(number)));
    },
    async create(title, description, labels) {
      return issue(await call(issues, "POST", { title, description, labels: labels.join(",") }));
    },
    async edit(number, { title, body, state, labels, assignees }) {
      const assignee_ids = assignees?.map(name => {
        const id = ids.get(name);
        if (!id) throw forgeFailure(0);
        return id;
      });
      return issue(await call(item(number), "PUT", {
        title, description: body, labels: labels?.join(","), assignee_ids,
        state_event: state && (state === "closed" ? "close" : "reopen"),
      }));
    },
    async changeLabels(number, add, remove) {
      await call(item(number), "PUT", { add_labels: add.join(",") || undefined, remove_labels: remove.join(",") || undefined });
    },
    async lockClaim(name) {
      let id: unknown;
      try { id = record(await call(`${base}/labels`, "POST", { name, color: "#7ba95b" })).id; }
      catch (error) {
        if (error instanceof ForgeError && error.code === "conflict") return undefined;
        throw error;
      }
      if (typeof id !== "number") throw forgeFailure(0);
      return async () => { await call(`${base}/labels/${id}`, "DELETE"); };
    },
    async comment(number, body) {
      const { id } = record(await call(`${item(number)}/notes`, "POST", { body }));
      if (typeof id !== "number") throw forgeFailure(0);
      return { url: `${issueUrl(repo, number, "gitlab")}#note_${id}` };
    },
    async currentUser() {
      return remember(record(await call("/user")));
    },
  };
});
