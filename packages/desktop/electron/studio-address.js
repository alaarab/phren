// The address and request rules of Phren Studio: the Tailscale address parser
// (shared with the settings page), the API answer check and what the Studio
// view may request. Pure, with no Electron imports, so tests use them directly.

export { parseStudioAddress } from "../ui/studio-address.js";

function parseIpv4(address) {
  if (!/^(?:0|[1-9]\d{0,2})(?:\.(?:0|[1-9]\d{0,2})){3}$/.test(address)) return null;
  const parts = address.split(".").map(Number);
  return parts.every((part) => part <= 255) ? parts : null;
}

function parseIpv6(address) {
  if (!address || address.includes(".") || address.includes("%")) return null;
  if (!/^[0-9a-f:]+$/i.test(address)) return null;
  const double = address.indexOf("::");
  if (double !== -1 && address.indexOf("::", double + 2) !== -1) return null;
  let groups;
  if (double !== -1) {
    const head = address.slice(0, double);
    const tail = address.slice(double + 2);
    const headGroups = head ? head.split(":") : [];
    const tailGroups = tail ? tail.split(":") : [];
    if ([...headGroups, ...tailGroups].some((group) => !group)) return null;
    if (headGroups.length + tailGroups.length > 7) return null;
    groups = [
      ...headGroups,
      ...Array(8 - headGroups.length - tailGroups.length).fill("0"),
      ...tailGroups,
    ];
  } else {
    groups = address.split(":");
    if (groups.length !== 8) return null;
  }
  if (groups.some((group) => !/^[0-9a-f]{1,4}$/i.test(group))) return null;
  return groups.map((group) => Number.parseInt(group, 16));
}

/** Whether one resolved address is in Tailscale's IPv4 or IPv6 range. */
export function isTailnetAddress(address) {
  if (typeof address !== "string" || !address) return false;
  if (address.includes(":")) {
    const groups = parseIpv6(address);
    return !!groups && groups[0] === 0xfd7a && groups[1] === 0x115c && groups[2] === 0xa1e0;
  }
  const parts = parseIpv4(address);
  return !!parts && parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127;
}

const TAILSCALE_INTERFACE = /^(?:tailscale|utun)/i;
const ONE_ADDRESS = new Set(["255.255.255.255", "ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff"]);

/** Whether Tailscale is up on this computer, from `os.networkInterfaces()`: its own interface has this
 * computer's one Tailscale address. The address range alone proves nothing, since any network may hand
 * it out. An interface that Tailscale was given another name for counts as off. */
export function tailscaleIsUp(interfaces) {
  return Object.entries(interfaces ?? {}).some(([name, addresses]) => TAILSCALE_INTERFACE.test(name) &&
    (addresses ?? []).some(({ address, netmask }) => ONE_ADDRESS.has(netmask) && isTailnetAddress(address)));
}

/** The proxy rules of the Studio session: everything goes to a proxy that is not there, except these
 * origins. webRequest does not see WebRTC; the proxy holds it as well. */
export function studioProxy(origins) {
  const direct = origins.filter(Boolean).map((origin) => {
    const { hostname, port } = new URL(origin);
    return `${hostname}:${port || 80}`;
  });
  return { proxyRules: "http://127.0.0.1:9", proxyBypassRules: ["<-loopback>", ...direct].join(",") };
}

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
