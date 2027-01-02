import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PairedPhone } from "./owner-proof.js";
import { screenSupported } from "./screen-platform.js";
import { runScreen, type ScreenCommandDeps } from "./screen-command.js";
import { activeScreenPolicy, endScreenPolicy, installCommand, newScreenPolicy, phoneMark, policyPlace, readScreenPolicy, type PolicyPlace, type ScreenPolicy } from "./screen-policy.js";

const ONE: PairedPhone = { key: Buffer.alloc(32, 1).toString("base64"), kind: "iphone" }, TWO: PairedPhone = { key: Buffer.alloc(32, 2).toString("base64"), kind: "android" };

// Ownership and modes are what is tested, and Windows has neither.
describe.runIf(process.platform !== "win32")("the switch for the screen view", () => {
  let root: string, place: PolicyPlace, said: string[];
  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "phren-policy-"));
    vi.stubEnv("PHREN_BRIDGE_HOME", path.join(root, "bridge"));
    await mkdir(path.join(root, "library", "Phren"), { recursive: true, mode: 0o755 });
    // This user stands in for root: only the owner's number differs.
    place = { file: path.join(root, "library", "Phren", "screen.json"), owner: process.getuid!(), top: path.join(root, "library"), uid: process.getuid!() };
    said = [];
    for (const name of ["log", "error"] as const) vi.spyOn(console, name).mockImplementation(text => { said.push(String(text)); });
  });
  afterEach(async () => { vi.restoreAllMocks(); vi.unstubAllEnvs(); await rm(root, { recursive: true, force: true }); });
  const store = async (policy: ScreenPolicy) => { await writeFile(place.file, JSON.stringify(policy)); await chmod(place.file, 0o644); };
  const policy = () => newScreenPolicy([{ key: ONE.key, name: "Sample phone" }], place);

  it("counts only a file nobody but its owner could write", async () => {
    const good = policy();
    expect(await readScreenPolicy(place)).toBeUndefined();
    await store(good);
    expect(await readScreenPolicy(place)).toEqual(good);
    expect(await readScreenPolicy({ ...place, owner: place.owner + 1 })).toBeUndefined();
    expect(await readScreenPolicy({ ...place, uid: place.uid + 1 })).toBeUndefined();
    for (const [target, mode, back] of [[place.file, 0o664, 0o644], [path.dirname(place.file), 0o775, 0o755], [place.top, 0o757, 0o755]] as const) {
      await chmod(target, mode); expect(await readScreenPolicy(place), target).toBeUndefined();
      await chmod(target, back); expect(await readScreenPolicy(place), target).toEqual(good);
    }
    await rename(place.file, `${place.file}.real`); await symlink(`${place.file}.real`, place.file);
    expect(await readScreenPolicy(place)).toBeUndefined();
  });

  it("ignores a file it does not understand completely", async () => {
    for (const change of [{ version: 2 }, { phones: [] }, { control: false }, { phones: [{ key: "x", name: "Sample phone" }] }, { phones: [{ key: ONE.key, name: "two\nlines" }] }]) {
      await writeFile(place.file, JSON.stringify({ ...policy(), ...change }));
      expect(await readScreenPolicy(place), JSON.stringify(change)).toBeUndefined();
    }
  });

  it("is off by a note without a password, until it is switched on again", async () => {
    const first = policy();
    await store(first); await endScreenPolicy(first);
    expect(await activeScreenPolicy(place)).toBeUndefined();
    const second = policy();
    await store(second);
    expect(await activeScreenPolicy(place)).toEqual(second);
    await writeFile(path.join(root, "bridge", "screen", "off.json"), "broken");
    expect(await activeScreenPolicy(place)).toBeUndefined();
  });

  it("lives where only root writes, and its command is valid shell carrying only encoded content", () => {
    const real = policyPlace(501, "darwin"), command = installCommand(newScreenPolicy([{ key: ONE.key, name: "it's `x` $(y)" }], real), real, "darwin");
    expect(real).toMatchObject({ file: "/Library/Application Support/Phren/screen-501.json", owner: 0, top: "/" });
    execFileSync("sh", ["-n", "-c", command]);
    expect(command).not.toMatch(/it's|\$\(y\)/);
  });

  it("has its own place and command on Linux", () => {
    const real = policyPlace(1000, "linux"), command = installCommand(newScreenPolicy([{ key: ONE.key, name: "it's `x` $(y)" }], real), real, "linux");
    expect(real).toMatchObject({ file: "/etc/phren/screen-1000.json", owner: 0, top: "/" });
    execFileSync("sh", ["-n", "-c", command]);
    expect(command).not.toMatch(/it's|\$\(y\)|wheel|chmod -N/);
  });

  it("is offered on a Mac and on Hyprland, not inside WSL or on another desktop", () => {
    const all = () => true;
    expect(screenSupported("darwin", "23.0.0", all)).toBe(true);
    expect(screenSupported("darwin", "22.0.0", all)).toBe(false);
    expect(screenSupported("linux", "7.3.10", all)).toBe(true);
    expect(screenSupported("linux", "6.6.0-microsoft-standard-WSL2", all)).toBe(false);
    expect(screenSupported("linux", "7.3.10", file => !/hyprland/i.test(file))).toBe(false);
    expect(screenSupported("win32", "10.0.0", all)).toBe(false);
  });

  describe("phren screen", () => {
    let prompts: string[];
    const run = (args: string[], extra: Partial<ScreenCommandDeps> = {}) => runScreen(args, { supported: () => true, phones: async () => [ONE], place, env: {}, build: async () => "/unused",
      admin: async (command, prompt) => {
        prompts.push(prompt);
        const content = /\/bin\/echo (\S+) \|/.exec(command)?.[1];
        if (content) await store(JSON.parse(Buffer.from(content, "base64").toString()) as ScreenPolicy); else await rm(place.file, { force: true });
        return "done";
      }, ...extra });
    beforeEach(() => { prompts = []; });

    it("is off, goes on behind the system's prompt and off again", async () => {
      expect(await run([])).toBe(0);
      expect(said).toEqual(["Screen view: off"]);
      expect(await run(["on"])).toBe(0);
      expect(prompts).toEqual([expect.stringContaining(`iPhone (${phoneMark(ONE.key)})`)]);
      expect(await activeScreenPolicy(place)).toMatchObject({ phones: [{ key: ONE.key, name: "iPhone" }] });
      expect(said.join("\n")).toContain("not a lock");
      expect(await run(["off"])).toBe(0);
      expect(await activeScreenPolicy(place)).toBeUndefined();
    });
    it("adds mouse and keyboard only when that is asked for, and says so before the password", async () => {
      expect(await run(["on"])).toBe(0);
      expect((await activeScreenPolicy(place))?.control).toBeUndefined();
      expect(await run(["on", "--control"])).toBe(0);
      expect((await activeScreenPolicy(place))?.control).toBe(true);
      expect(prompts.map(prompt => prompt.includes("mouse and keyboard"))).toEqual([false, true]);
      await run(["status"]);
      expect(said.at(-1)).toContain("can do here what you can");
      expect(said.at(-1)).toContain("an agent too");
    });
    it("changes nothing when the prompt is cancelled, claims to work or the store is unsafe", async () => {
      expect(await run(["on"], { admin: async () => "cancelled" })).toBe(1);
      expect(await run(["on"], { admin: async () => "done" })).toBe(1);
      await chmod(place.top, 0o777);
      expect(await run(["on"])).toBe(1);
      expect(await activeScreenPolicy(place)).toBeUndefined();
    });
    it("is off at once even when nobody enters the password", async () => {
      await run(["on"]);
      expect(await run(["off"], { admin: async () => "cancelled" })).toBe(0);
      expect(await readScreenPolicy(place)).toBeDefined();
      expect(await activeScreenPolicy(place)).toBeUndefined();
    });
    it("does not ask over SSH, without a phone or on another system", async () => {
      expect(await run(["on"], { env: { SSH_CONNECTION: "192.0.2.1 1 192.0.2.2 22" } })).toBe(1);
      expect(await run(["on"], { phones: async () => [] })).toBe(1);
      expect(await run(["on"], { supported: () => false })).toBe(1);
      expect(await run(["on", "--force"])).toBe(1);
      expect(prompts).toEqual([]);
    });
    it("lets the person choose among several phones and name them", async () => {
      const phones = async () => [ONE, TWO];
      expect(await run(["on"], { phones })).toBe(1);
      expect(said.at(-1)).toContain(phoneMark(TWO.key));
      expect(await run(["on", "--phone", "00000000"], { phones })).toBe(1);
      expect(await run(["on", "--phone", `${phoneMark(TWO.key)}=Kitchen phone`], { phones })).toBe(0);
      expect((await activeScreenPolicy(place))?.phones).toEqual([{ key: TWO.key, name: "Kitchen phone" }]);
    });
  });
});
