import { randomUUID } from "node:crypto";
import { BridgeError } from "./protocol.js";

interface Device {
  code: string;
  approved?: string;
  client: string;
  expires: number;
  next: number;
  interval: number;
}
const pending = new Map<string, Device>();
const unavailable = () => new BridgeError(502, "GitLab sign-in is unavailable.");

async function post(endpoint: string, fields: Record<string, string>) {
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

export async function startDevice() {
  const client = process.env.PHREN_GITLAB_CLIENT_ID?.trim();
  if (!client) throw new BridgeError(404, "Use a personal access token.");
  for (const [key, device] of pending) if (device.expires <= Date.now()) pending.delete(key);
  if (pending.size >= 16) throw new BridgeError(429, "Too many pending sign-ins.");
  const data = await post("authorize_device", { client_id: client, scope: "api" });
  if (typeof data.user_code !== "string" || typeof data.device_code !== "string" || !data.device_code || !/^[A-Z0-9-]{4,32}$/i.test(data.user_code)
    || data.verification_uri !== "https://gitlab.com/oauth/device" || !Number.isSafeInteger(data.expires_in) || data.expires_in < 1) throw unavailable();
  const interval = Number.isSafeInteger(data.interval) && data.interval > 0 ? data.interval : 5;
  const id = randomUUID(), expires = Date.now() + Math.min(1800, data.expires_in) * 1000;
  pending.set(id, { client, code: data.device_code, expires, next: Date.now() + interval * 1000, interval });
  setTimeout(() => pending.delete(id), expires - Date.now()).unref();
  return { id, userCode: data.user_code, url: data.verification_uri, expires, interval };
}

export async function pollDevice(id: string, save: (token: string) => Promise<unknown>) {
  const device = pending.get(id);
  if (!device || Date.now() >= device.expires) { pending.delete(id); return { state: "expired" }; }
  if (Date.now() < device.next) return { state: "pending", interval: device.interval };
  device.next = Infinity;
  try {
    if (!device.approved) {
      const data = await post("token", { client_id: device.client, device_code: device.code, grant_type: "urn:ietf:params:oauth:grant-type:device_code" });
      if (data.error === "authorization_pending" || data.error === "slow_down") {
        if (data.error === "slow_down") device.interval += 5;
        return { state: "pending", interval: device.interval };
      }
      if (data.error === "expired_token" || Date.now() >= device.expires || data.error === "access_denied") {
        pending.delete(id);
        return { state: data.error === "access_denied" ? "refused" : "expired" };
      }
      if (data.error || typeof data.access_token !== "string" || !data.access_token) throw unavailable();
      device.approved = data.access_token as string;
    }
    try {
      const account = await save(device.approved);
      pending.delete(id);
      return { state: "connected", account };
    } catch (error) {
      if (error instanceof BridgeError && (error.status >= 500 || error.status === 409)) return { state: "pending", interval: device.interval };
      throw error;
    }
  } finally { device.next = Date.now() + device.interval * 1000; }
}
