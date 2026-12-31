// The address shape of Phren Studio, shared by the Electron shell and the
// settings page so both explain a refused address the same way.

const REFUSED = "Studio needs the computer's Tailscale address, like my-mac.tailnet.ts.net or 100.64.0.1.";
const BAD_PORT = "The port has to be between 1 and 65535.";
const DEFAULT_PORT = 8470;

const refuse = () => { throw new Error(REFUSED); };
const isLabel = (label) => label.length >= 1 && label.length <= 63 && /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label);
const isTailnetName = (host) => {
  if (!host.endsWith(".ts.net")) return false;
  const prefix = host.slice(0, -".ts.net".length);
  return prefix.length > 0 && !prefix.startsWith(".") && prefix.split(".").every(isLabel);
};
const isTailnetIp = (host) => {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!match) return false;
  const parts = match.slice(1);
  if (parts.some((part) => (part.length > 1 && part.startsWith("0")) || Number(part) > 255)) return false;
  return Number(parts[0]) === 100 && Number(parts[1]) >= 64 && Number(parts[1]) <= 127;
};
const isHost = (host) => isTailnetName(host) || isTailnetIp(host);

/** `{ origin }` for a Tailscale address, or an Error whose message is shown. */
export function parseStudioAddress(text) {
  if (typeof text !== "string") refuse();
  let value = text.trim().toLowerCase();
  if (!value || /[\s?#@\\]/.test(value)) refuse();
  if (value.includes("://")) {
    if (!value.startsWith("http://")) refuse();
    value = value.slice("http://".length);
  }
  // A path is allowed only as the bare root slash.
  const slash = value.indexOf("/");
  if (slash !== -1) {
    if (slash !== value.length - 1) refuse();
    value = value.slice(0, -1);
  }
  if (!value) refuse();
  const colon = value.indexOf(":");
  let host = colon === -1 ? value : value.slice(0, colon);
  const portText = colon === -1 ? null : value.slice(colon + 1);
  let port = DEFAULT_PORT;
  if (portText !== null) {
    if (!/^\d+$/.test(portText)) refuse();
    port = Number(portText);
    if (port < 1 || port > 65535) throw new Error(BAD_PORT);
  }
  if (host.endsWith(".")) host = host.slice(0, -1);
  if (!host || host.length > 253 || !isHost(host)) refuse();
  return { origin: `http://${host}:${port}` };
}
