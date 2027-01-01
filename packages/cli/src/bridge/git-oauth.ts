import { BridgeError } from "./protocol.js";

/** gitlab.com's OAuth endpoints, for signing in from the browser and for the new token every two hours. */

export const unavailable = () => new BridgeError(502, "GitLab sign-in is unavailable.");

export async function oauthPost(endpoint: string, fields: Record<string, string>) {
  try {
    const response = await fetch("https://gitlab.com/oauth/" + endpoint, {
      method: "POST", body: new URLSearchParams(fields), redirect: "manual", signal: AbortSignal.timeout(10000),
    });
    if (!response.ok && response.status !== 400 && response.status !== 401 && response.status !== 403) throw unavailable();
    const value = await response.json();
    if (!value || (!response.ok && !value.error)) throw unavailable();
    return value;
  } catch { throw unavailable(); }
}

export interface Tokens { token: string; refresh?: string; expires?: number }

export function tokens(data: { access_token?: unknown; refresh_token?: unknown; expires_in?: unknown }): Tokens | undefined {
  const { access_token: token, refresh_token: refresh, expires_in: seconds } = data;
  if (typeof token !== "string" || !token) return undefined;
  return { token, ...(typeof refresh === "string" && refresh && Number.isSafeInteger(seconds) && (seconds as number) > 0 ? { refresh, expires: Date.now() + (seconds as number) * 1000 } : {}) };
}

/** A new pair for a refresh token, or nothing when GitLab refuses it. */
export async function renewToken(client: string, refresh: string): Promise<Required<Tokens> | undefined> {
  const data = await oauthPost("token", { client_id: client, refresh_token: refresh, grant_type: "refresh_token" });
  if (data.error) return undefined;
  const next = tokens(data);
  if (!next?.refresh || !next.expires) throw unavailable();
  return next as Required<Tokens>;
}
