import { z } from "zod";
import { address, chooseHost, markQuestionShown } from "./git-discovery.js";
import { pollDevice, startDevice } from "./git-device.js";
import { allCredentials, type Credential, type Grant, materialize, removeSaved, setConnected, writeHostToken } from "./git-host-auth.js";
import { HostApiError, hostJson, tokenDestination } from "./git-host-http.js";
import { invalidatePullsForDomain } from "./git.js";
import { BridgeError, type Json } from "./protocol.js";
import type { HostKind } from "./git-remote-url.js";

/** The API an account of this address answers on: the one the owner's `phren.<domain>.api` names, unless the account is pinned to another. */
async function accountApi(kind: HostKind, domain: string, pinned?: string) {
  if (kind === "github") {
    const origin = pinned ?? "https://" + domain;
    return { origin, base: origin === "https://github.com" ? "https://api.github.com" : origin + "/api/v3" };
  }
  const { api } = await tokenDestination(process.cwd(), { kind, domain });
  const origin = new URL(api!).origin;
  return pinned && pinned !== origin ? { origin: pinned, base: pinned + (kind === "gitlab" ? "/api/v4" : "/api/v1") } : { origin, base: api! };
}

async function identity(kind: HostKind, base: string, token: string, oauth = false) {
  const { json } = await hostJson<Json>(base + "/user", {
    token, scheme: kind === "gitlab" && !oauth ? "private-token" : "bearer", timeoutMs: 5000,
  });
  const user = kind === "github" ? json?.login : json?.username;
  if (typeof user !== "string" || !/^[a-z0-9_.-]{1,200}$/i.test(user) || user.includes(token)) throw new HostApiError("auth", "Invalid account.");
  return { user, agent: kind === "gitboy" && !!json.agent_token };
}

function publicAccount(row: Credential, user = row.user) {
  const source = row.source === "file" ? "saved" : row.source === "cli" ? (row.kind === "github" ? "gh" : "glab") : "environment";
  return { id: row.id, kind: row.kind, domain: row.domain, address: new URL(row.origin).host, user: user ?? null, source };
}

async function check(row: Credential) {
  try {
    const { base } = await accountApi(row.kind, row.domain, row.origin);
    const { user } = await identity(row.kind, base, (await materialize(row)).token, row.oauth);
    if (row.user && row.user !== user) throw new HostApiError("auth", "Account changed.");
    return { ...publicAccount(row, user), state: "connected" };
  } catch (error) {
    return { ...publicAccount(row), state: error instanceof HostApiError && error.reason === "auth" ? "sign-in-again" : "unreachable" };
  }
}

export async function addAccount(kind: HostKind, domain: string, token: string, oauth = false, grant?: Grant) {
  if (domain === "github.com") throw new BridgeError(400, "Use gh auth login for github.com.");
  if (domain === "gitlab.com" && kind !== "gitlab") throw new BridgeError(400, "Choose GitLab for gitlab.com.");
  const { origin, base } = await accountApi(kind, domain);
  const result = await identity(kind, base, token, oauth).catch(error => {
    throw new BridgeError(error instanceof HostApiError && error.reason === "auth" ? 400 : 502, "Could not verify this account.");
  });
  const row = await writeHostToken(domain, kind, token, result.user, undefined, result.agent, origin, oauth, grant);
  await chooseHost(domain, kind);
  return { ...publicAccount(row), state: "connected" };
}

export async function accountRoute(action: string, data: Json) {
  switch (action) {
    case "list": return { accounts: await Promise.all((await allCredentials()).map(check)), gitlabDevice: !!process.env.PHREN_GITLAB_CLIENT_ID?.trim() };
    case "host": {
      const domain = address(z.string().parse(data.domain));
      if (data.shown === true && data.kind === undefined) {
        markQuestionShown(domain);
        return { ok: true, domain, shown: true };
      }
      const kind = z.enum(["github", "gitlab", "gitboy", "later"]).parse(data.kind);
      if (domain === "github.com" || domain === "gitlab.com") throw new BridgeError(400, "This host is already known.");
      await chooseHost(domain, kind);
      invalidatePullsForDomain(domain);
      return { ok: true, domain, kind };
    }
    case "device": return startDevice();
    case "poll": return pollDevice(z.string().uuid().parse(data.id), (token, grant) => addAccount("gitlab", "gitlab.com", token, true, grant));
    case "add": {
      const domain = address(z.string().parse(data.domain));
      const kind = z.enum(["github", "gitlab", "gitboy"]).parse(data.kind);
      if (data.token === undefined) {
        const matches = (await allCredentials(true)).filter(row => row.domain === domain && row.kind === kind
          && row.source !== "file" && (!data.user || row.user === data.user));
        if (matches.length !== 1) throw new BridgeError(409, "Sign in at the source and choose one account.");
        const account = await check(matches[0]);
        if (account.state === "connected") await setConnected(matches[0], true);
        return { account };
      }
      return { account: await addAccount(kind, domain, z.string().trim().min(1).max(4096).parse(data.token)) };
    }
    case "check":
    case "remove": {
      const row = (await allCredentials()).find(row => row.id === data.id);
      if (!row) throw new BridgeError(404, "Unknown account.");
      if (action === "check") return { account: await check(row) };
      if (row.source === "file") await removeSaved(row);
      else await setConnected(row, false);
      return { ok: true };
    }
    default: throw new BridgeError(404, "Unknown account action.");
  }
}
