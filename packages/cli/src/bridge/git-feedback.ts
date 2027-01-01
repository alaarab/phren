import { z } from "zod";
import { currentAccount } from "./git-host-auth.js";
import { HostApiError, hostJson, tokenDestination } from "./git-host-http.js";
import { detectHost } from "./git-hosts.js";
import { withWriteAccount } from "./git-selection.js";
import { invalidatePulls, normalizeRemote, remoteIdentity } from "./git.js";
import { git, gitRoot } from "./projects.js";
import { BridgeError, type Json } from "./protocol.js";

const feedback = z.object({
  expectedAccount: z.string().min(1),
  expectedRemote: z.string().min(1).max(512),
  number: z.number().int().positive(),
  action: z.enum(["comment", "approve", "requestChanges"]),
  body: z.string().trim().min(1).max(60000).optional(),
  expectedHeadSha: z.string().regex(/^[a-f0-9]{40,64}$/i).optional(),
});

/** A review is tied to the commit shown on the card. A request comment
 * belongs to the thread and needs no commit. Never retry either write. */
export async function gitFeedback(cwd: string, data: unknown): Promise<Json> {
  const input = feedback.parse(data);
  const { number, action, body, expectedHeadSha: sha } = input;
  if ((action !== "comment" && !sha) || (action !== "approve" && !body)) throw new BridgeError(400, "Missing review text or head.");
  const root = await gitRoot(cwd);
  if (!root) throw new BridgeError(409, "The checkout changed.");
  const host = await detectHost(root, (await git(root, "branch", "--show-current")).trim());
  return withWriteAccount(root, host, input.expectedAccount, async () => {
    const row = currentAccount.getStore()!;
    const repo = await remoteIdentity(root, host);
    if (!repo || repo !== normalizeRemote(input.expectedRemote) || !repo.startsWith(row.domain + "/")) {
      throw new BridgeError(409, "Refresh the request before posting.", { code: "git-remote-changed" });
    }
    const project = row.kind === "github" ? repo.slice(row.domain.length + 1) : host.webUrl!.split("/").slice(3).join("/");
    try {
      if (row.kind === "github" && /^[\w.-]+\/[\w.-]+$/.test(project)) {
        const base = row.domain === "github.com" ? "https://api.github.com" : row.origin + "/api/v3";
        const comment = action === "comment";
        const path = comment ? `issues/${number}/comments` : `pulls/${number}/reviews`;
        await hostJson(`${base}/repos/${project}/${path}`, {
          token: row.token, scheme: "bearer", method: "POST",
          body: comment ? { body } : { body, commit_id: sha, event: action === "approve" ? "APPROVE" : "REQUEST_CHANGES" },
        });
      } else if (row.kind === "gitlab" && action !== "requestChanges") {
        const { api } = await tokenDestination(root, host);
        if (!api || new URL(api).origin !== row.origin) throw new BridgeError(409, "Host address changed.");
        const path = action === "comment" ? "notes" : "approve";
        await hostJson(`${api}/projects/${encodeURIComponent(project)}/merge_requests/${number}/${path}`, {
          token: row.token, scheme: row.oauth ? "bearer" : "private-token", method: "POST", body: action === "comment" ? { body } : { sha },
        });
      } else return { ok: false, reason: "unsupported" };
      return { ok: true, number, action };
    } catch (error) {
      if (!(error instanceof HostApiError)) throw error;
      return { ok: false, reason: error.reason, message: "The host could not accept this feedback." };
    } finally { invalidatePulls(root); }
  });
}
