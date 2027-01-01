import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resolveHostToken } from "./git-host-auth.js";

describe.skipIf(process.platform === "win32")("asking glab for a host's sign-in", () => {
  const saved = { ...process.env };
  let folder: string;
  const asked = () => readFile(path.join(folder, "asked"), "utf8").then(text => text.trim().split("\n"), () => []);
  const config = async (dir: string, text: string) => { await mkdir(path.join(folder, dir), { recursive: true }); await writeFile(path.join(folder, dir, "config.yml"), text); };

  beforeEach(async () => {
    folder = await mkdtemp(path.join(tmpdir(), "phren-glab-"));
    for (const name of Object.keys(process.env)) if (/TOKEN|^GLAB_|^GITLAB_|^XDG_CONFIG/.test(name)) delete process.env[name];
    await mkdir(path.join(folder, "bin"));
    // Notes what it was asked, and with how many tokens in its environment.
    await writeFile(path.join(folder, "bin", "glab"), `#!/bin/sh\necho "$5 $(env | grep -ciE '^[a-z_]*token|^glab_enable_ci')" >> '${folder}/asked'\necho "from-glab"\n`, { mode: 0o700 });
    Object.assign(process.env, { HOME: folder, PHREN_BRIDGE_HOME: path.join(folder, "bridge"), XDG_CONFIG_DIRS: path.join(folder, "all-users"), PATH: `${path.join(folder, "bin")}${path.delimiter}${saved.PATH}` });
  });
  afterEach(async () => {
    for (const name of Object.keys(process.env)) if (!(name in saved)) delete process.env[name];
    Object.assign(process.env, saved);
    await rm(folder, { recursive: true, force: true });
  });

  it("asks only about hosts in glab's own config", async () => {
    await config(".config/glab-cli", "host: gitlab.com\nhosts:\n  gitlab.com:\n    token:\n  GitLab.example:\n    user: sam\n");
    for (const other of ["gitlab.other.example", "constructor", "hosts", "token"]) expect(await resolveHostToken("gitlab", other)).toBeUndefined();
    expect(await asked()).toEqual([]);
    expect(await resolveHostToken("gitlab", "gitlab.example")).toEqual({ token: "from-glab", source: "cli" });
    expect(await asked()).toEqual(["gitlab.example 0"]);
  });

  it("does not ask without a config, or with one it cannot read", async () => {
    expect(await resolveHostToken("gitlab", "gitlab.example")).toBeUndefined();
    for (const text of ["", "hosts:\n", "hosts: gitlab.example\n", "- gitlab.example\n", "hosts: [gitlab.example\n"]) {
      await config(".config/glab-cli", text);
      expect(await resolveHostToken("gitlab", "gitlab.example")).toBeUndefined();
    }
    expect(await asked()).toEqual([]);
  });

  it("uses glab's sign-in for its host, and the environment's for the host it names", async () => {
    await config(".config/glab-cli", "hosts:\n  gitlab.example: {}\n");
    Object.assign(process.env, { GITLAB_TOKEN: "a", GL_TOKEN: "b", GITLAB_ACCESS_TOKEN: "c", OAUTH_TOKEN: "d", CI_JOB_TOKEN: "e", GLAB_ENABLE_CI_AUTOLOGIN: "true" });
    expect(await resolveHostToken("gitlab", "gitlab.example")).toEqual({ token: "from-glab", source: "cli" });
    expect(await asked()).toEqual(["gitlab.example 0"]);
    expect(await resolveHostToken("gitlab", "gitlab.com")).toEqual({ token: "a", source: "environment" });
  });

  it("finds glab's config where glab keeps it", async () => {
    const text = (host: string) => `hosts:\n  ${host}: {}\n`;
    await config("xdg/glab-cli", text("xdg.example")); await config("all-users/glab-cli", text("all.example")); await config("own", text("own.example"));
    process.env.XDG_CONFIG_HOME = path.join(folder, "xdg");
    expect(await resolveHostToken("gitlab", "xdg.example")).toBeDefined();
    expect(await resolveHostToken("gitlab", "all.example")).toBeDefined();
    expect(await resolveHostToken("gitlab", "own.example")).toBeUndefined();
    process.env.GLAB_CONFIG_DIR = path.join(folder, "own");
    expect(await resolveHostToken("gitlab", "own.example")).toBeDefined();
    expect(await resolveHostToken("gitlab", "xdg.example")).toBeUndefined();
  });
});
