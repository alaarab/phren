import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pairedPhones } from "./owner-proof.js";
import { activeScreenPolicy, newScreenPolicy, type PolicyPlace } from "./screen-policy.js";
import { forgetPushRegistrations, gatewayConnections, parseProcessRows, phoneKeys, runUnpair } from "./unpair.js";

const KEY_A = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8g";
const KEY_B = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAICEiIyQlJicoKSorLC0uLzAxMjM0NTY3ODk6Ozw9Pj9A";
const PHONE = 'restrict,pty,command="sh ~/.local/share/phren/bridge/dispatch"';
const FILE = [
  "# my own key",
  "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFh me@laptop",
  `${PHONE} ${KEY_A} phren-iphone`,
  `restrict,command="sh ~/.local/share/phren/bridge/dispatch-scoped peer:mini" ${KEY_B} phren-computer:mini`,
  `${PHONE} ${KEY_B} phren-android`,
  "",
].join("\n");

// phren unpair refuses to run on Windows, where phones pair with WSL or not at all.
describe.skipIf(process.platform === "win32")("phren unpair", () => {
  let directory: string, log: string[], errors: string[];
  beforeEach(async () => {
    directory = await mkdtemp(path.join(tmpdir(), "phren-unpair-"));
    await writeFile(path.join(directory, "authorized_keys"), FILE, { mode: 0o600 });
    log = []; errors = [];
    vi.spyOn(console, "log").mockImplementation((...parts) => { log.push(parts.join(" ")); });
    vi.spyOn(console, "error").mockImplementation((...parts) => { errors.push(parts.join(" ")); });
  });
  afterEach(async () => { vi.restoreAllMocks(); await rm(directory, { recursive: true, force: true }); });
  const file = () => readFile(path.join(directory, "authorized_keys"), "utf8");

  it("lists only phone keys, with the fingerprint ssh-keygen shows", async () => {
    const keys = phoneKeys(FILE);
    expect(keys.map(key => key.device)).toEqual(["ios", "android"]);
    // ssh-keygen -lf on KEY_A prints this fingerprint.
    expect(keys[0].fingerprint).toBe("SHA256:mKqU+0K8OhKmA8bBQi9Rz0Q5l7/g160hIP+rJYSTNj4");
    expect(await runUnpair([], { sshDirectory: directory, endConnections: async () => { throw new Error("listing must not end connections"); } })).toBe(0);
    expect(log.join("\n")).toContain("1. iPhone  SHA256:");
    expect(await file()).toBe(FILE);
  });

  it("removes the chosen phone, leaves every other line as it was, and ends open connections", async () => {
    let ended = 0;
    expect(await runUnpair(["1"], { sshDirectory: directory, endConnections: async () => { ended++; return 2; }, forgetPush: async () => 3 })).toBe(0);
    expect(await file()).toBe(FILE.replace(`${PHONE} ${KEY_A} phren-iphone\n`, ""));
    expect(ended).toBe(1);
    expect(log.join("\n")).toContain("Ended 2 open Phren connections");
    expect(log.join("\n")).toContain("Removed 3 notification registrations");
  });

  describe("a phone that may view the screen", () => {
    const quiet = { endConnections: async () => 0, forgetPush: async () => 0 };
    const [iphone] = pairedPhones(FILE);
    let place: PolicyPlace;
    beforeEach(async () => {
      vi.stubEnv("PHREN_BRIDGE_HOME", path.join(directory, "bridge"));
      // This user stands in for root.
      const top = path.join(directory, "library");
      await mkdir(top, { mode: 0o755 });
      place = { file: path.join(top, "screen.json"), owner: process.getuid!(), top, uid: process.getuid!() };
      await writeFile(place.file, JSON.stringify(newScreenPolicy([{ key: iphone.key, name: "Sample phone" }], place)), { mode: 0o644 });
    });
    afterEach(() => vi.unstubAllEnvs());

    it("does not get viewing back when the same key is paired again", async () => {
      expect(await runUnpair(["1"], { sshDirectory: directory, screenPlace: place, ...quiet })).toBe(0);
      expect(log.join("\n")).toContain("phren screen on");
      await writeFile(path.join(directory, "authorized_keys"), FILE, { mode: 0o600 });
      expect(await activeScreenPolicy(place)).toBeUndefined();
    });
    it("keeps viewing when another phone goes", async () => {
      expect(await runUnpair(["2"], { sshDirectory: directory, screenPlace: place, ...quiet })).toBe(0);
      expect(await activeScreenPolicy(place)).toBeDefined();
    });
    it("is removed even when viewing could not be switched off, and says so", async () => {
      await writeFile(path.join(directory, "bridge"), "in the way");
      expect(await runUnpair(["1"], { sshDirectory: directory, screenPlace: place, ...quiet })).toBe(1);
      expect(phoneKeys(await file()).map(key => key.device)).toEqual(["android"]);
      expect(errors.join("\n")).toContain("phren screen off");
    });
  });

  it("removes by fingerprint and with --all, and never touches a computer or personal key", async () => {
    const android = phoneKeys(FILE)[1].fingerprint;
    expect(await runUnpair([android], { sshDirectory: directory, endConnections: async () => 0, forgetPush: async () => 0 })).toBe(0);
    expect(phoneKeys(await file()).map(key => key.device)).toEqual(["ios"]);
    expect(await runUnpair(["--all"], { sshDirectory: directory, endConnections: async () => 0, forgetPush: async () => 0 })).toBe(0);
    const left = await file();
    expect(phoneKeys(left)).toEqual([]);
    expect(left).toContain("me@laptop");
    expect(left).toContain("phren-computer:mini");
  });

  it("ends what was said about a phone with it, and keeps what was said about the others", async () => {
    const raw = (key: string) => Buffer.from(key.split(" ")[1], "base64").subarray(19).toString("base64"), list = path.join(directory, "phone-keys.json");
    vi.stubEnv("PHREN_BRIDGE_HOME", directory);
    await writeFile(list, JSON.stringify({ v: 1, keys: [raw(KEY_A)], refused: [raw(KEY_B)] }), { mode: 0o600 });
    const quiet = { sshDirectory: directory, endConnections: async () => 0, forgetPush: async () => 0 };
    expect(await runUnpair(["1"], quiet)).toBe(0);
    expect(JSON.parse(await readFile(list, "utf8"))).toEqual({ v: 1, keys: [], refused: [raw(KEY_B)] });
    expect(await runUnpair(["--all"], quiet)).toBe(0);
    expect(JSON.parse(await readFile(list, "utf8"))).toEqual({ v: 1, keys: [], refused: [] });
    vi.unstubAllEnvs();
  });

  it("changes nothing and ends nothing when no phone matches", async () => {
    const never = async () => { throw new Error("must not end connections"); };
    expect(await runUnpair(["7"], { sshDirectory: directory, endConnections: never })).toBe(1);
    expect(await runUnpair(["SHA256:nope"], { sshDirectory: directory, endConnections: never })).toBe(1);
    expect(await file()).toBe(FILE);
    expect(errors.join("\n")).toContain("No paired phone matches");
  });

  it("reports failure when the key is gone but open connections could not be ended", async () => {
    expect(await runUnpair(["1"], { sshDirectory: directory, endConnections: async () => { throw new Error("ps failed"); } })).toBe(1);
    expect(phoneKeys(await file()).length).toBe(1);
    expect(errors.join("\n")).toContain("may keep working");
  });
});

describe("notification registrations", () => {
  let root: string;
  beforeEach(async () => { root = await mkdtemp(path.join(tmpdir(), "phren-unpair-push-")); vi.stubEnv("PHREN_BRIDGE_HOME", root); });
  afterEach(async () => { vi.unstubAllEnvs(); vi.restoreAllMocks(); await rm(root, { recursive: true, force: true }); });

  it("with no Hook running, drops the saved registrations so the next Hook starts without them", async () => {
    const file = path.join(root, "push-devices.json");
    await writeFile(file, JSON.stringify([{ deviceID: "a" }, { deviceID: "b" }]));
    expect(await forgetPushRegistrations(root)).toBe(2);
    await expect(readFile(file, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
    expect(await forgetPushRegistrations(root)).toBe(0);
  });

  it.skipIf(process.platform === "win32")("a removal whose notification step fails says so and exits non-zero; --notifications retries only that step", async () => {
    const errors: string[] = [];
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation((...parts) => { errors.push(parts.join(" ")); });
    await writeFile(path.join(root, "authorized_keys"), FILE, { mode: 0o600 });
    expect(await runUnpair(["1"], { sshDirectory: root, endConnections: async () => 0, forgetPush: async () => { throw new Error("Hook rejected the request."); } })).toBe(1);
    expect(errors.join("\n")).toContain("may still get alerts");
    const never = async () => { throw new Error("must not end connections"); };
    expect(await runUnpair(["--notifications"], { sshDirectory: root, endConnections: never, forgetPush: async () => 1 })).toBe(0);
    expect(phoneKeys(await readFile(path.join(root, "authorized_keys"), "utf8")).length).toBe(1);
  });
});

describe("the SSH connections unpair ends", () => {
  const root = "/Users/me/.local/share/phren/bridge";
  const rows = parseProcessRows([
    "    1     0     0 /sbin/launchd",
    "  100     1     0 sshd-session: me [priv]",
    "  101   100   501 sshd-session: me@notty",
    `  102   101   501 nc -U ${root}/hook.sock`,
    "  200     1     0 sshd: me [priv]",
    "  201   200   501 sshd: me@pts/3",
    "  202   201   501 -zsh",
    "  203   202   501 node /usr/local/bin/phren unpair 1",
    "  300     1     0 sshd-session: me [priv]",
    "  301   300   501 sshd-session: me@notty",
    "  400     1     0 sshd-session: me [priv]",
    "  401   400   501 sshd-session: me@ttys004",
    `  402   401   501 /opt/node/bin/node ${root}/current/bridge-hook.mjs ssh`,
    "  403   402   501 -zsh -l",
    "  500     1     0 sshd-session: other [priv]",
    "  501   500   502 sshd-session: other@notty",
    "  600     1     0 sshd-session: me [priv]",
    "  601   600   501 sshd-session: me@notty",
    `  602   601   501 nc -U ${root}/hook.sock`,
    "  603   601   501 /usr/libexec/sftp-server",
    "  700     1     0 sshd-session: me [priv]",
    "  701   700   501 sshd-session: me",
    "  800     1     0 sshd: me [priv]",
    "  801   800   501 sshd: me@notty",
    "  802   801   501 sshd: me@internal-sftp",
  ].join("\n"));

  it("ends connections running only the Phren gateway or nothing, and no one else's", () => {
    const { sessions, children } = gatewayConnections(rows, { uid: 501, root, self: 203 });
    // 701 signed in and has not opened a channel yet; 801/802 is an SFTP transfer.
    expect(sessions).toEqual([101, 301, 401, 701]);
    expect(children).toEqual([102, 402]);
  });

  it("never ends the connection the command itself runs in", () => {
    const own = parseProcessRows(["  701   700   501 sshd-session: me@notty", `  702   701   501 node ${root}/current/bridge-hook.mjs ssh`].join("\n"));
    expect(gatewayConnections(own, { uid: 501, root, self: 702 }).sessions).toEqual([]);
  });
});

describe("push registration changes", () => {
  it("a registration that started before a forget cannot bring the forgotten phones back", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "phren-push-order-"));
    vi.stubEnv("PHREN_BRIDGE_HOME", root);
    try {
      const { ApprovalPushService } = await import("./push.js");
      const service = new ApprovalPushService();
      await service.start();
      const device = (id: string) => ({ deviceID: `${id}a3f2c1e-5b6d-4e7f-8a9b-0c1d2e3f4a5b`, hostID: "1b2c3d4e-5f60-4718-8293-a4b5c6d7e8f9", token: "ab".repeat(32), environment: "development" });
      await service.register(device("1"));
      // Not awaited: the registration's write is still on its way when forget is asked for.
      const registering = service.register(device("2"));
      const removed = await service.forgetAll();
      await registering;
      expect(removed).toBe(2);
      expect(service.status.devices).toBe(0);
      expect(JSON.parse(await readFile(path.join(root, "push-devices.json"), "utf8"))).toEqual([]);
      // A Hook started afterwards loads nothing.
      const next = new ApprovalPushService();
      await next.start();
      expect(next.status.devices).toBe(0);
    } finally { vi.unstubAllEnvs(); await rm(root, { recursive: true, force: true }); }
  });
});
