import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync } from "node:fs";
import { gatewayCommand, knownHostsPath, loadComputers, masterExitArgs, masterKey, parseWslList, sshArgs } from "./hosts.js";

const KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIEp8VWGvSO7U7OMdQo3CQgkVv41Gw2cztUk5uiefMuhg";
let root: string;
const previous = process.env.PHREN_BRIDGE_HOME;
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "desktop-hosts-"));
  process.env.PHREN_BRIDGE_HOME = root;
  await writeFile(path.join(root, "id_ed25519_desktop"), "private desktop");
  await writeFile(path.join(root, "id_ed25519_dispatch"), "private dispatch");
  await writeFile(path.join(root, "other"), "private other");
});
afterEach(async () => { process.env.PHREN_BRIDGE_HOME = previous; await rm(root, { recursive: true, force: true }); });

const peers = (name: string) => `version: 1\ncomputers:\n  - name: ${name}\n    address: box\n    username: me\n    port: 2222\n    hostKey: ${KEY}\n`;

describe("loadComputers", () => {
  it("offers one bounded background reload when a distribution needs another five seconds after a seven-second list", async () => {
    await writeFile(path.join(root, "desktop.yaml"), peers("Desk"));
    const execFile = vi.fn((_file: string, args: string[], options: { signal: AbortSignal },
      done: (error: Error | null, value?: { stdout: Buffer }) => void) => {
      const listing = args[0] === "--list";
      const delay = listing ? 7_000 : args[1] === "Cold" ? 5_000 : 90_000;
      const timer = setTimeout(() => done(null, { stdout: Buffer.from("Cold\nStalled\n") }), delay);
      options.signal.addEventListener("abort", () => {
        clearTimeout(timer);
        done(new Error("Timed out"));
      }, { once: true });
    });
    vi.resetModules();
    vi.doMock("node:child_process", () => ({ execFile }));
    vi.stubGlobal("process", Object.create(process, { platform: { value: "win32" } }));
    vi.stubEnv("PHREN_DESKTOP_WSL", "on");
    try {
      const hosts = await import("./hosts.js");
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const startup = hosts.loadStartupComputers();
      await vi.advanceTimersByTimeAsync(10_000);
      const { computers, retry } = await startup;
      expect(computers.map(c => c.name)).toEqual(["This computer", "Desk"]);
      expect(retry).toBeDefined();
      const reload = retry!();
      await vi.advanceTimersByTimeAsync(40_000);
      const recovered = await reload;
      expect(recovered.map(c => c.name)).toEqual(["WSL: Cold", "Desk"]);
      expect(execFile).toHaveBeenCalledTimes(6);
      expect(vi.getTimerCount()).toBe(0);
      await writeFile(path.join(root, "desktop.yaml"), peers("New desk"));
      const changed = hosts.loadComputers(recovered);
      await vi.advanceTimersByTimeAsync(10_000);
      expect((await changed).map(c => c.name)).toEqual(["WSL: Cold", "New desk"]);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
      vi.doUnmock("node:child_process");
      vi.resetModules();
    }
  }, 5000);

  it("makes SSH and ready WSL computers available before Electron's 20 s deadline despite a 25 s probe", async () => {
    await writeFile(path.join(root, "desktop.yaml"), peers("Desk"));
    const execFile = vi.fn((_file: string, args: string[], options: { signal?: AbortSignal },
      done: (error: Error | null, value?: { stdout: Buffer }) => void) => {
      if (args[0] === "--list") return setTimeout(() => done(null, { stdout: Buffer.from("Ready\nSlow\n") }), 7_000);
      if (args[1] === "Ready") return done(null);
      const timer = setTimeout(() => done(null), 25_000);
      options.signal?.addEventListener("abort", () => {
        clearTimeout(timer);
        done(new Error("Timed out"));
      }, { once: true });
    });
    vi.resetModules();
    vi.doMock("node:child_process", () => ({ execFile }));
    vi.stubGlobal("process", Object.create(process, { platform: { value: "win32" } }));
    vi.stubEnv("PHREN_DESKTOP_WSL", "on");
    try {
      const hosts = await import("./hosts.js");
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const ready = vi.fn();
      const loading = hosts.loadComputers().then(ready);
      await vi.advanceTimersByTimeAsync(15_000);
      expect(execFile).toHaveBeenCalledTimes(3);
      await vi.waitFor(() => expect(ready).toHaveBeenCalledWith([
        expect.objectContaining({ wsl: "Ready" }), expect.objectContaining({ name: "Desk" }),
      ]), { timeout: 1000 });
      await loading;
    } finally {
      vi.useRealTimers();
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
      vi.doUnmock("node:child_process");
      vi.resetModules();
    }
  });

  it("is only this computer when nothing is linked", async () => {
    expect(await loadComputers()).toEqual([{ name: "This computer", local: true, server: "default" }]);
  });

  it("uses desktop.yaml and the desktop key when it exists, ignoring hooks.yaml", async () => {
    await writeFile(path.join(root, "hooks.yaml"), peers("Peer"));
    await writeFile(path.join(root, "desktop.yaml"), peers("Desk"));
    const [, desk, ...more] = await loadComputers();
    expect(more).toEqual([]);
    expect(desk).toMatchObject({ name: "Desk", address: "box", port: 2222, server: "default", keyFile: path.join(root, "id_ed25519_desktop") });
  });

  it("falls back to hooks.yaml with the dispatch key", async () => {
    await writeFile(path.join(root, "hooks.yaml"), peers("Peer"));
    const [, peer] = await loadComputers();
    expect(peer).toMatchObject({ name: "Peer", keyFile: path.join(root, "id_ed25519_dispatch") });
  });

  it("names the file and field that is wrong", async () => {
    await writeFile(path.join(root, "desktop.yaml"), "version: 1\ncomputers:\n  - name: X\n");
    await expect(loadComputers()).rejects.toThrow(/desktop\.yaml is invalid at computers\[0\]\.address/);
  });
});

const CONTROL_PATH = new RegExp(`^ControlPath=/tmp/phren-desktop-\\d+/[0-9a-f]{24}-${process.pid}-(\\d)$`);

function controlPath(args: string[]): string {
  const option = args.find(arg => arg.startsWith("ControlPath="));
  if (!option) throw new Error("no ControlPath in args");
  return option;
}

// OpenSSH ControlMaster sockets and key paths: POSIX only.
describe.skipIf(process.platform === "win32")("sshArgs", () => {
  it("pins the host key, uses the computer's key and passes the command as one argument", async () => {
    await writeFile(path.join(root, "desktop.yaml"), peers("Desk"));
    const [, desk] = await loadComputers();
    const args = sshArgs(desk, "phren-hook v1 pipe");
    expect(args).toContain("StrictHostKeyChecking=yes");
    expect(args).toContain("BatchMode=yes");
    expect(args).toContain("ClearAllForwardings=yes");
    expect(args).toContain("ControlPersist=60");
    expect(args).toContain("ServerAliveInterval=15");
    expect(args).toContain("ServerAliveCountMax=3");
    expect(args.slice(args.indexOf("-i"), args.indexOf("-i") + 2)).toEqual(["-i", path.join(root, "id_ed25519_desktop")]);
    expect(args.slice(-2)).toEqual(["me@box", "phren-hook v1 pipe"]);
    expect(args).not.toContain("-tt");
    expect(sshArgs(desk, "x", { tty: true })).toContain("-tt");
  });

  it("keys the master socket by identity and slot", async () => {
    await writeFile(path.join(root, "desktop.yaml"), peers("Desk"));
    const [, desk] = await loadComputers();
    expect(controlPath(sshArgs(desk, "x"))).toMatch(CONTROL_PATH);
    expect(controlPath(sshArgs(desk, "x"))).toMatch(/-0$/);
    const slot2 = controlPath(sshArgs(desk, "x", { slot: 2 }));
    expect(slot2).toMatch(/-2$/);
    // Same key, same slot: stable path.
    expect(slot2).toBe(controlPath(sshArgs(desk, "x", { slot: 2 })));
    expect(slot2).not.toBe(controlPath(sshArgs(desk, "x")));
  });

  it("never shares a master between two identities for the same destination", async () => {
    await writeFile(path.join(root, "desktop.yaml"), peers("Desk"));
    const [, desk] = await loadComputers();
    const other = { ...desk, keyFile: path.join(root, "id_ed25519_dispatch") };
    expect(controlPath(sshArgs(other, "x"))).not.toBe(controlPath(sshArgs(desk, "x")));
    // Teardown targets the exact master each identity's channels used.
    expect(controlPath(masterExitArgs(desk, 1))).toBe(controlPath(sshArgs(desk, "x", { slot: 1 })));
    expect(controlPath(masterExitArgs(other, 1))).toBe(controlPath(sshArgs(other, "x", { slot: 1 })));
  });

  it("rewrites the pinned known_hosts after revoke deleted it", async () => {
    await writeFile(path.join(root, "desktop.yaml"), peers("Desk"));
    const [, desk] = await loadComputers();
    sshArgs(desk, "x");
    await rm(knownHostsPath(masterKey(desk)));
    sshArgs(desk, "x");
    expect(existsSync(knownHostsPath(masterKey(desk)))).toBe(true);
  });

  it("pools channels by identity and destination, not by name", async () => {
    await writeFile(path.join(root, "desktop.yaml"), peers("Desk"));
    const [, desk] = await loadComputers();
    expect(masterKey({ ...desk, name: "Alias" })).toBe(masterKey(desk));
    expect(masterKey({ ...desk, keyFile: path.join(root, "other") })).not.toBe(masterKey(desk));
    expect(masterKey({ ...desk, port: 22 })).not.toBe(masterKey(desk));
  });

  it("isolates a changed pin or private key at the same pathname", async () => {
    await writeFile(path.join(root, "desktop.yaml"), peers("Desk"));
    const [, desk] = await loadComputers();
    const originalKey = masterKey(desk);
    const originalPath = controlPath(sshArgs(desk, "x"));
    const repinned = { ...desk, hostKey: "ssh-ed25519 AAAANEWPIN" };
    expect(masterKey(repinned)).not.toBe(originalKey);
    expect(controlPath(sshArgs(repinned, "x"))).not.toBe(originalPath);
    await writeFile(desk.keyFile!, "private replacement");
    expect(masterKey(desk)).not.toBe(originalKey);
    expect(controlPath(sshArgs(desk, "x"))).not.toBe(originalPath);
    const alias = path.join(root, "alias");
    await writeFile(alias, "private replacement");
    expect(masterKey({ ...desk, keyFile: alias })).toBe(masterKey(desk));
  });

  it("refuses the local computer", () => {
    expect(() => sshArgs({ name: "This computer", local: true, server: "default" }, "x")).toThrow(/local/);
  });
});

describe.skipIf(process.platform === "win32")("masterExitArgs", () => {
  it("targets one slot's ControlMaster", async () => {
    await writeFile(path.join(root, "desktop.yaml"), peers("Desk"));
    const [, desk] = await loadComputers();
    const args = masterExitArgs(desk, 3);
    expect(args).toContain("-F");
    expect(args).toContain("/dev/null");
    expect(controlPath(args)).toMatch(/-3$/);
    expect(args.slice(args.indexOf("-p"), args.indexOf("-p") + 2)).toEqual(["-p", "2222"]);
    expect(args).toContain("me@box");
    expect(args.slice(-2)).toEqual(["-O", "exit"]);
  });

  it("refuses the local computer", () => {
    expect(() => masterExitArgs({ name: "This computer", local: true, server: "default" }, 0)).toThrow(/local/);
  });
});

describe("WSL", () => {
  it("reads wsl.exe's UTF-16 distribution list and skips Docker Desktop's", () => {
    const listed = Buffer.from("\uFEFFUbuntu\r\ndocker-desktop\r\nDebian\r\ndocker-desktop-data\r\n", "utf16le");
    expect(parseWslList(listed)).toEqual(["Ubuntu", "Debian"]);
    expect(parseWslList(Buffer.from("Ubuntu-24.04\n"))).toEqual(["Ubuntu-24.04"]);
  });

  it("runs gateway commands through wsl.exe in the distribution's home, with no SSH", () => {
    const wsl = { name: "WSL: Ubuntu", local: false, wsl: "Ubuntu", server: "default" };
    expect(gatewayCommand(wsl, "phren-hook v1 pipe")).toEqual({
      file: "wsl.exe",
      args: ["-d", "Ubuntu", "--cd", "~", "--exec", "env", "SSH_ORIGINAL_COMMAND=phren-hook v1 pipe", "sh", ".local/share/phren/bridge/dispatch"],
    });
    expect(() => sshArgs(wsl, "phren-hook v1 pipe")).toThrow(/WSL/);
  });
});
