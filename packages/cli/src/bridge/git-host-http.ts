import type { Json } from "./protocol.js";
import { git } from "./projects.js";

/** A small JSON client for the git hosts the Hook reads over HTTP. Every call
 * has a deadline, never follows a redirect to another origin with the token,
 * and turns a host's refusal into one of a few reasons clients can act on. */

export type HostFailure = "auth" | "not-found" | "unreachable" | "failed";

export class HostApiError extends Error {
  /** `body` is the host's own JSON for a refusal (gitboy's `details`, say). */
  constructor(public reason: HostFailure, message: string, public status = 0, public body: unknown = null) { super(message); }
}

function checkedUrl(raw: string) {
  let url;
  try { url = new URL(raw); } catch { throw new HostApiError("failed", "Invalid git host API address."); }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.username || url.password || url.hash || (url.protocol !== "https:" && !(local && url.protocol === "http:"))) {
    throw new HostApiError("failed", "Invalid git host API address.");
  }
  return url;
}

/** For a question whose refusal is an answer: a 403 or 404 is "nothing there", any other failure stays one. */
export function notThere(error: unknown): { json: unknown } {
  if (error instanceof HostApiError && (error.status === 403 || error.status === 404)) return { json: null };
  throw error;
}

/** The API root for a domain: `git config --global phren.<domain>.api` when
 * set (a self-hosted server on another port or path), else the host's
 * default. Only the user's global config counts: a repository's own config is
 * writable by whatever runs in the checkout, and must never be able to send
 * a stored token to another server. */
export async function apiRoot(root: string, domain: string, fallback: string): Promise<string> {
  const configured = (await git(root, "config", "--global", "--get", `phren.${domain}.api`).catch(() => "")).trim();
  let resolved;
  try { resolved = new URL(configured || fallback); } catch { throw new HostApiError("failed", "Invalid git host API address."); }
  resolved.username = resolved.password = "";
  const api = checkedUrl(resolved.href);
  if (api.search) throw new HostApiError("failed", "Invalid git host API address.");
  return api.href.replace(/\/+$/, "");
}

/** Resolve the exact endpoint once, so Connect can check and use the same URL.
 * Only the hostname/port is exposed to clients, never API URL credentials. */
export async function tokenDestination(root: string, host: { kind: string | null; domain: string | null }): Promise<{ api: string | null; apiHost: string | null }> {
  if (!host.domain || (host.kind !== "gitlab" && host.kind !== "gitboy")) return { api: null, apiHost: host.domain };
  const api = await apiRoot(root, host.domain, `https://${host.domain}/api/${host.kind === "gitlab" ? "v4" : "v1"}`);
  const url = new URL(api);
  return { api, apiHost: url.host.toLowerCase() };
}

export function hostRedactor(token?: string) {
  // A short value is no key, and would be found inside commit ids and words.
  const keys = Object.entries(process.env).filter(([key, value]) => /(?:_TOKEN|_PASSWORD|_SECRET|_KEY)$/i.test(key) && (value?.length ?? 0) >= 8).map(([, value]) => value);
  const secrets = [...new Set([token, ...keys].filter((value): value is string => !!value))].sort((a, b) => b.length - a.length);
  return (text: string) => {
    for (const secret of secrets) text = text.replaceAll(secret, "[redacted]");
    return text;
  };
}

export interface HostRequest {
  token?: string;
  /** How the token is sent: GitLab's PRIVATE-TOKEN header or a bearer token. */
  scheme: "private-token" | "bearer";
  method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  body?: Json;
  timeoutMs?: number;
}

export async function hostJson<T = unknown>(url: string, request: HostRequest): Promise<{ status: number; json: T; headers: Headers }> {
  checkedUrl(url);
  const headers: Record<string, string> = { accept: "application/json", "user-agent": "phren-hook" };
  if (request.token) {
    if (request.scheme === "private-token") headers["PRIVATE-TOKEN"] = request.token;
    else headers.authorization = `Bearer ${request.token}`;
  }
  if (request.body !== undefined) headers["content-type"] = "application/json";
  let response: Response;
  try {
    response = await fetch(url, {
      method: request.method ?? "GET", headers, redirect: "manual",
      body: request.body === undefined ? undefined : JSON.stringify(request.body),
      signal: AbortSignal.timeout(request.timeoutMs ?? 15_000),
    });
  } catch (error) {
    const timedOut = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
    throw new HostApiError("unreachable", timedOut ? `${new URL(url).host} did not answer within ${Math.round((request.timeoutMs ?? 15_000) / 1000)} seconds.` : `Could not reach ${new URL(url).host}.`);
  }
  if (response.status >= 300 && response.status < 400) throw new HostApiError("failed", `${new URL(url).host} redirected the API call; set its API address with git config phren.<domain>.api <url>.`, response.status);
  const text = await response.text().catch(() => { throw new HostApiError("unreachable", "Incomplete host response."); });
  let json: unknown = null;
  const redact = hostRedactor(request.token);
  // A host can echo a submitted credential in any field, including errors.
  try {
    json = text ? JSON.parse(text, (key, value) => {
      if (redact(key) !== key) return undefined;
      return typeof value === "string" ? redact(value) : value;
    }) : null;
  } catch { json = null; }
  if (response.status >= 400) {
    const message = json && typeof json === "object" ? (json as Json).message ?? (json as Json).error : undefined;
    const detail = (typeof message === "string" ? message : message ? JSON.stringify(message) : "").slice(0, 500);
    const status = response.status;
    if (status === 403 && (response.headers.get("x-ratelimit-remaining") === "0" || response.headers.has("retry-after") || /rate limit|too many requests/i.test(detail))) {
      throw new HostApiError("failed", detail || "The host rate limit was reached.", 429);
    }
    if (status === 401) throw new HostApiError("auth", detail || "The host refused the token: it is missing, expired or revoked.", 401);
    if (status === 403) throw new HostApiError("auth", detail || "The token cannot read this repository; it needs read access to its code, requests and pipelines.", 403);
    if (status === 404) throw new HostApiError("not-found", detail || "The host has no such repository, or the token cannot see it.", 404);
    throw new HostApiError("failed", `${new URL(url).host} answered ${status}${detail ? ": " + detail : ""}`, status, json);
  }
  return { status: response.status, json: json as T, headers: response.headers };
}

/** An https link, or nothing: hosts' links are shown and opened as-is. */
export function safeLink(value: unknown): string | undefined {
  return typeof value === "string" && /^https?:\/\//.test(value) ? value.slice(0, 2048) : undefined;
}
