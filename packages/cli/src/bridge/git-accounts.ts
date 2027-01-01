import { z } from "zod";
import { changeAccount, type Asker } from "./git-account-change.js";
import { cardLine } from "./owner-press.js";
import { address, chooseHost, markQuestionShown } from "./git-discovery.js";
import { pollDevice, startDevice } from "./git-device.js";
import { allCredentials, gitHostsFile, listHostTokens, type Credential, type Grant, materialize, removeSaved, setConnected, writeHostToken } from "./git-host-auth.js";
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
  const agent = kind === "gitboy" && json.agent_token && typeof json.agent_token === "object" ? json.agent_token as Json : undefined;
  return { user, agent: !!agent || (kind === "gitboy" && !!json.agent_token), ...(typeof agent?.expires_at === "string" ? { expires: agent.expires_at.slice(0, 40) } : {}) };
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

const kindName = (kind: HostKind) => kind === "github" ? "GitHub" : kind === "gitlab" ? "GitLab" : "gitboy";
/** A card about one account: its host, its kind and its name, and never its key. */
const accountCard = (verb: string, kind: HostKind, user: string | undefined, domain: string, lines: string[] = []) => ({
  title: cardLine(`${verb} the ${kindName(kind)} account${user ? ` @${user}` : ""} for ${domain}`, 200), detail: lines.map(line => cardLine(line, 200)).join("\n") });

/** Save the account a key belongs to, after the owner's yes. Nothing is saved before. */
export async function addAccount(by: Asker, kind: HostKind, domain: string, token: string, oauth = false, grant?: Grant): Promise<Json> {
  if (domain === "github.com") throw new BridgeError(400, "Use gh auth login for github.com.");
  if (domain === "gitlab.com" && kind !== "gitlab") throw new BridgeError(400, "Choose GitLab for gitlab.com.");
  return changeAccount(by, `${kind} ${domain}`, ["add", kind, domain, token, oauth], {
    read: async () => {
      const { origin, base } = await accountApi(kind, domain);
      const result = await identity(kind, base, token, oauth).catch(error => {
        throw new BridgeError(error instanceof HostApiError && error.reason === "auth" ? 400 : 502, "Could not verify this account.");
      });
      return { origin, ...result };
    },
    card: ({ origin, user, agent, expires }) => accountCard("Add", kind, user, domain, [
      ...(new URL(origin).host === domain ? [] : [`Its API is at ${new URL(origin).host}`]), ...(agent ? [`An agent's key${expires ? `, until ${expires.slice(0, 10)}` : ""}`] : []),
      "Phren can then read and write there in this name."]),
    same: value => value,
    act: async ({ origin, user, agent, expires }) => {
      const row = await writeHostToken(domain, kind, token, user, undefined, agent, origin, oauth, grant);
      await chooseHost(domain, kind);
      return { ok: true, account: { ...publicAccount(row), state: "connected", ...(agent ? { agent: true } : {}), ...(expires ? { expires } : {}) } };
    },
  });
}

/** Forget a saved account, or leave one of `gh`, `glab` or the environment alone from now on. */
export function removeAccount(by: Asker, row: Credential): Promise<Json> {
  return changeAccount(by, `${row.kind} ${row.domain}`, ["remove", row.id], {
    read: async () => {
      const now = (await allCredentials()).find(item => item.id === row.id);
      if (!now) throw new BridgeError(404, "Unknown account.");
      return now;
    },
    card: now => accountCard(now.source === "file" ? "Remove" : "Stop using", now.kind, now.user, now.domain, [`On this computer. Your account on ${now.domain} itself stays.`]),
    same: now => [now.id, now.origin, now.source],
    act: async now => {
      if (now.source === "file") await removeSaved(now);
      else await setConnected(now, false);
      return { ok: true };
    },
  });
}

/** `phren bridge git-host remove`: every key saved for one address. */
async function forgetHost(by: Asker, domain: string): Promise<Json> {
  const rows = async () => {
    const all = await listHostTokens();
    if (all === "unsafe") throw new BridgeError(409, `${gitHostsFile()} is readable by other users; run chmod 600 on it.`);
    return all.filter(row => row.domain === domain);
  };
  if (!(await rows()).length) return { ok: true };
  return changeAccount(by, `host ${domain}`, ["forget", domain], {
    read: rows,
    card: found => ({ title: cardLine(`Remove ${found.length === 1 ? "the account" : `all ${found.length} accounts`} saved for ${domain}`, 200), detail: found.map(row => cardLine(row.user ? `@${row.user}` : row.kind, 120)).slice(0, 8).join("\n") }),
    same: found => found.map(row => [row.kind, row.user]),
    act: async () => { await writeHostToken(domain, "gitlab", ""); return { ok: true }; },
  });
}

/** `by` says whose word this is. Everything that adds or removes an account goes through `changeAccount`. */
export async function accountRoute(action: string, data: Json, by: Asker): Promise<Json> {
  // Asking again for an answer: after a removal there is no account left to look up.
  if (["add", "remove", "forget"].includes(action) && by.press) {
    const answer = await by.presses?.resume(by.press);
    if (answer) return answer;
  }
  switch (action) {
    case "list": return { accounts: await Promise.all((await allCredentials()).map(check)), gitlabDevice: !!process.env.PHREN_GITLAB_CLIENT_ID?.trim(), phone: !!await by.presses?.phones() };
    case "phone": return { phone: !!await by.presses?.phones() };
    case "cancel": return { ok: true, cancelled: by.presses?.cancel(z.string().uuid().parse(data.press)) ?? false };
    case "forget": return forgetHost(by, address(z.string().parse(data.domain)));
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
    case "poll": return pollDevice(z.string().uuid().parse(data.id), (token, grant) => addAccount(by, "gitlab", "gitlab.com", token, true, grant));
    case "add": {
      const domain = address(z.string().parse(data.domain));
      const kind = z.enum(["github", "gitlab", "gitboy"]).parse(data.kind);
      if (data.token === undefined) {
        const matches = (await allCredentials(true)).filter(row => row.domain === domain && row.kind === kind
          && row.source !== "file" && (!data.user || row.user === data.user));
        if (matches.length !== 1) throw new BridgeError(409, "Sign in at the source and choose one account.");
        const [row] = matches, account = await check(row);
        // One that is in use already needs no yes: nothing changes.
        if (account.state !== "connected" || (await allCredentials()).some(item => item.id === row.id)) return { account };
        return changeAccount(by, `${kind} ${domain}`, ["use", row.id], {
          read: () => check(row),
          card: now => accountCard("Use", kind, now.user ?? undefined, domain, [`It is signed in with ${now.source === "environment" ? "a key of this computer's environment" : now.source}.`]),
          same: now => now,
          act: async now => { if (now.state === "connected") await setConnected(row, true); return { ok: now.state === "connected", account: now }; },
        });
      }
      return addAccount(by, kind, domain, z.string().trim().min(1).max(4096).parse(data.token));
    }
    case "check":
    case "remove": {
      const row = (await allCredentials()).find(row => row.id === data.id);
      if (!row) throw new BridgeError(404, "Unknown account.");
      if (action === "check") return { account: await check(row) };
      return removeAccount(by, row);
    }
    default: throw new BridgeError(404, "Unknown account action.");
  }
}
