import { describe, expect, it } from "vitest";
// @ts-expect-error -- plain JavaScript of the Electron shell
import { isTailnetAddress, parseStudioAddress, readStudioInfo, studioProxy, studioRequestAllowed, tailscaleIsUp } from "../electron/studio-address.js";

const REFUSED = "Studio needs the computer's Tailscale address, like my-mac.tailnet.ts.net or 100.64.0.1.";
const BAD_PORT = "The port has to be between 1 and 65535.";
const OTHER = "Something else answers at this address, not Phren Studio.";
const ORIGIN = "http://my-mac.tailnet.ts.net:8470";

describe("parseStudioAddress", () => {
  it("turns a Tailscale name or 100.64/10 address into an http origin on 8470 by default", () => {
    expect(parseStudioAddress("my-mac.tailnet.ts.net")).toEqual({ origin: "http://my-mac.tailnet.ts.net:8470" });
    expect(parseStudioAddress("  BOX.TAILNET.TS.NET  ")).toEqual({ origin: "http://box.tailnet.ts.net:8470" });
    expect(parseStudioAddress("http://my-mac.tailnet.ts.net/")).toEqual({ origin: "http://my-mac.tailnet.ts.net:8470" });
    expect(parseStudioAddress("HTTP://MY-MAC.TAILNET.TS.NET:9000/")).toEqual({ origin: "http://my-mac.tailnet.ts.net:9000" });
    expect(parseStudioAddress("box.tailnet.ts.net:9001")).toEqual({ origin: "http://box.tailnet.ts.net:9001" });
    expect(parseStudioAddress("http://100.64.0.1:65535/")).toEqual({ origin: "http://100.64.0.1:65535" });
    expect(parseStudioAddress("100.127.255.254")).toEqual({ origin: "http://100.127.255.254:8470" });
    expect(parseStudioAddress("100.64.0.1:1")).toEqual({ origin: "http://100.64.0.1:1" });
    expect(parseStudioAddress("my-mac.tailnet.ts.net.")).toEqual({ origin: "http://my-mac.tailnet.ts.net:8470" });
    expect(parseStudioAddress("MY-MAC.TAILNET.TS.NET.:9000")).toEqual({ origin: "http://my-mac.tailnet.ts.net:9000" });
    expect(parseStudioAddress(`${"a".repeat(63)}.tailnet.ts.net`)).toEqual({ origin: `http://${"a".repeat(63)}.tailnet.ts.net:8470` });
    const maxHost = `${"a".repeat(63)}.${"b".repeat(63)}.${"c".repeat(63)}.${"d".repeat(54)}.ts.net`;
    expect(maxHost).toHaveLength(253);
    expect(parseStudioAddress(maxHost)).toEqual({ origin: `http://${maxHost}:8470` });
  });

  it.each([
    "",
    "   ",
    "https://my-mac.tailnet.ts.net",
    "ftp://my-mac.tailnet.ts.net",
    "file:///etc/hosts",
    "file:/etc/hosts",
    "javascript:alert(1)",
    "data:text/html,hi",
    "my-mac.tailnet.ts.net.example.com",
    "box.ts.net.example.com",
    "ts.net",
    ".ts.net",
    "my-mac.ts.net.example.com",
    "my-mac.tailnet.ts.net/path",
    "my-mac.tailnet.ts.net/?q=1",
    "my-mac.tailnet.ts.net?q=1",
    "my-mac.tailnet.ts.net#frag",
    "user@my-mac.tailnet.ts.net",
    "user:pass@my-mac.tailnet.ts.net",
    "http://user@my-mac.tailnet.ts.net",
    "100.63.255.255",
    "100.128.0.1",
    "101.64.0.1",
    "99.64.0.1",
    "100.64.0",
    "100.64.0.1.1",
    "100.64.0.256",
    "100.64.000.1",
    "100.64.0.0x1",
    "100.64.0.1:abc",
    "100.64.0.1:",
    "my-mac.tailnet.ts.net..example",
    "my_mac.tailnet.ts.net",
    "http://",
    "my-mac.tailnet.ts.net..",
    `${"a".repeat(64)}.tailnet.ts.net`,
    `${"a".repeat(63)}.${"b".repeat(63)}.${"c".repeat(63)}.${"d".repeat(55)}.ts.net`,
    "[fd7a:115c:a1e0::1]",
    "fd7a:115c:a1e0::1",
  ])("refuses %j with the address sentence", (input) => {
    expect(() => parseStudioAddress(input)).toThrow(REFUSED);
  });

  it.each(["my-mac.tailnet.ts.net:0", "my-mac.tailnet.ts.net:65536", "100.64.0.1:70000", "box.tailnet.ts.net:00000"])(
    "refuses port in %j with the port sentence",
    (input) => {
      expect(() => parseStudioAddress(input)).toThrow(BAD_PORT);
    },
  );
});

describe("isTailnetAddress", () => {
  it.each([
    "100.64.0.1",
    "100.127.255.254",
    "fd7a:115c:a1e0::1",
    "fd7a:115c:a1e0:0000:0000:0000:0000:0001",
    "FD7A:115C:A1E0::ABCD",
    "fd7a:115c:a1e0::",
  ])("accepts %s", (address) => {
    expect(isTailnetAddress(address)).toBe(true);
  });

  it.each([
    "",
    "100.63.255.255",
    "100.128.0.1",
    "100.64.0",
    "100.64.0.256",
    "100.64.000.1",
    "example.com",
    "not an address",
    "::ffff:100.64.0.1",
    "fd7a:115c:a1e0::100.64.0.1",
    "::ffff:6440:0001",
    "fd7a:115c::1",
    "fd7a:115c:a1e0:::1",
    "fd7a:115c:a1e0:0:0:0:0:0:1",
    "fd7a:115c:a1e0::1%eth0",
    "fd7a:115c:a1e0:12345::1",
  ])("refuses %j", (address) => {
    expect(isTailnetAddress(address)).toBe(false);
  });
});

describe("studioProxy", () => {
  it("lets only the given origins past a proxy that is not there, this computer included", () => {
    expect(studioProxy(["http://my-mac.tailnet.ts.net:8470", null])).toEqual({
      proxyRules: "http://127.0.0.1:9", proxyBypassRules: "<-loopback>,my-mac.tailnet.ts.net:8470",
    });
    expect(studioProxy([null, null]).proxyBypassRules).toBe("<-loopback>");
    // An address on port 80 has no port in its origin, and must not open every port of that computer.
    expect(studioProxy(["http://my-mac.tailnet.ts.net:80"]).proxyBypassRules).toBe("<-loopback>,my-mac.tailnet.ts.net:80");
  });
});

describe("readStudioInfo", () => {
  const good = JSON.stringify({ name: "Phren Studio", interface: 1 });

  it("accepts the app's interface", () => {
    expect(readStudioInfo(200, good)).toBeNull();
  });

  it("explains a Tailscale refusal", () => {
    expect(readStudioInfo(403, good)).toBe(
      "Studio does not know this device. Sign in to Tailscale on it with the same account as the computer.",
    );
  });

  it.each([
    [404, good],
    [500, good],
    [200, "{not json"],
    [200, JSON.stringify({ name: "Something else", interface: 1 })],
    [200, JSON.stringify({ name: "Phren Studio", interface: 1, extra: "x".repeat(65536) })],
    [200, "[]"],
    [200, "null"],
  ])("refuses another answer at status %i", (status, body) => {
    expect(readStudioInfo(status, body)).toBe(OTHER);
  });

  it("asks for updates in both directions", () => {
    expect(readStudioInfo(200, JSON.stringify({ name: "Phren Studio", interface: 2 }))).toBe(
      "This Studio is newer than the app. Update Phren.",
    );
    expect(readStudioInfo(200, JSON.stringify({ name: "Phren Studio", interface: 1.5 }))).toBe(
      "This Studio is newer than the app. Update Phren.",
    );
    expect(readStudioInfo(200, JSON.stringify({ name: "Phren Studio", interface: 0 }))).toBe(
      "This Studio is older than the app needs. Update Phren Studio.",
    );
    expect(readStudioInfo(200, JSON.stringify({ name: "Phren Studio", interface: "1" }))).toBe(
      "This Studio is older than the app needs. Update Phren Studio.",
    );
    expect(readStudioInfo(200, JSON.stringify({ name: "Phren Studio" }))).toBe(
      "This Studio is older than the app needs. Update Phren Studio.",
    );
  });
});

describe("studioRequestAllowed", () => {
  const allowed = [
    "http://my-mac.tailnet.ts.net:8470/",
    "http://my-mac.tailnet.ts.net:8470/app.js?v=1",
    "HTTP://MY-MAC.TAILNET.TS.NET:8470/Path",
    "ws://my-mac.tailnet.ts.net:8470/ws",
    "WS://MY-MAC.TAILNET.TS.NET:8470/socket",
    "blob:http://my-mac.tailnet.ts.net:8470/abc",
    "data:text/plain,hello",
  ];

  it.each(allowed)("allows %s for that origin", (url) => {
    expect(studioRequestAllowed(url, ORIGIN)).toBe(true);
  });

  it.each([
    "https://my-mac.tailnet.ts.net:8470/",
    "wss://my-mac.tailnet.ts.net:8470/ws",
    "http://my-mac.tailnet.ts.net:8471/",
    "http://my-mac.tailnet.ts.net/",
    "ws://my-mac.tailnet.ts.net:8471/ws",
    "ws://my-mac.tailnet.ts.net/ws",
    "http://box.tailnet.ts.net:8470/",
    "http://my-mac.tailnet.ts.net.example.com:8470/",
    "http://ts.net:8470/",
    "http://example.com:8470/",
    "http://user@my-mac.tailnet.ts.net:8470/",
    "http://user:pass@my-mac.tailnet.ts.net:8470/",
    "ws://user@my-mac.tailnet.ts.net:8470/ws",
    "http://my-mac.tailnet.ts.net:8470@example.com/",
    "http://100.64.0.1:8470/",
    "file:///etc/hosts",
    "javascript:alert(1)",
    "about:blank",
    "blob:http://example.com/abc",
    "blob:null/abc",
    "not a url",
  ])("refuses %s", (url) => {
    expect(studioRequestAllowed(url, ORIGIN)).toBe(false);
  });

  it("allows nothing without a valid http origin", () => {
    expect(studioRequestAllowed("http://my-mac.tailnet.ts.net:8470/", null)).toBe(false);
    expect(studioRequestAllowed("data:text/plain,hi", "https://my-mac.tailnet.ts.net:8470")).toBe(false);
    expect(studioRequestAllowed("data:text/plain,hi", "not a url")).toBe(false);
  });
});

describe("tailscaleIsUp", () => {
  const V4 = { address: "100.101.102.103", netmask: "255.255.255.255", family: "IPv4", internal: false };
  const V6 = { address: "fd7a:115c:a1e0::1", netmask: "ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff", family: "IPv6", internal: false };

  it("sees this computer's own Tailscale address on Tailscale's interface", () => {
    expect(tailscaleIsUp({ lo: [], tailscale0: [V4] })).toBe(true);
    expect(tailscaleIsUp({ utun4: [{ ...V6, address: "fe80::1", netmask: "ffff:ffff:ffff:ffff::" }, V6] })).toBe(true);
    expect(tailscaleIsUp({ Tailscale: [V4, V6] })).toBe(true);
  });

  it("does not take the address of a strange network for it", () => {
    expect(tailscaleIsUp({ wlan0: [{ ...V4, netmask: "255.192.0.0" }], en0: [V4, V6] })).toBe(false);
    expect(tailscaleIsUp({ utun3: [{ ...V4, address: "10.8.0.2" }], tailscale0: [] })).toBe(false);
    expect(tailscaleIsUp({ utun3: [{ ...V4, netmask: "255.192.0.0" }] })).toBe(false);
    expect(tailscaleIsUp({})).toBe(false);
    expect(tailscaleIsUp(undefined)).toBe(false);
  });
});
