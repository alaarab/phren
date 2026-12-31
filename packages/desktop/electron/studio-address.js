// The address and request rules of Phren Studio: the Tailscale address parser
// (shared with the settings page), the API answer check and what the Studio
// view may request. Pure, with no Electron imports, so tests use them directly.

export { parseStudioAddress } from "../ui/studio-address.js";

/** Why Studio at `status` is not usable, or null when its answer is right. */
export function readStudioInfo(status, text) {
  if (status === 403) return "Studio does not know this device. Sign in to Tailscale on it with the same account as the computer.";
  const wrong = "Something else answers at this address, not Phren Studio.";
  if (status !== 200 || typeof text !== "string" || text.length > 65536) return wrong;
  let info;
  try { info = JSON.parse(text); } catch { return wrong; }
  if (!info || typeof info !== "object" || Array.isArray(info) || info.name !== "Phren Studio") return wrong;
  if (typeof info.interface === "number" && info.interface > 1) return "This Studio is newer than the app. Update Phren.";
  if (info.interface !== 1) return "This Studio is older than the app needs. Update Phren Studio.";
  return null;
}

/** Whether `url` may be requested by the Studio view whose allowed origin is `origin`. */
export function studioRequestAllowed(url, origin) {
  let target;
  let base;
  try {
    target = new URL(url);
    base = new URL(origin);
  } catch {
    return false;
  }
  if (base.protocol !== "http:") return false;
  if (target.protocol === "http:") {
    return !target.username && !target.password && target.origin === base.origin;
  }
  if (target.protocol === "ws:") {
    return !target.username && !target.password && target.hostname === base.hostname && target.port === base.port;
  }
  if (target.protocol === "blob:") return target.origin === base.origin;
  if (target.protocol === "data:") return true;
  return false;
}
