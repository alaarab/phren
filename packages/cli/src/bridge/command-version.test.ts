import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { compareVersions, installedCommands, updateCommands, versionDrift } from "./command-version.js";

let root: string;
beforeEach(() => { root = realpathSync(mkdtempSync(path.join(tmpdir(), "phren-command-"))); vi.stubEnv("PHREN_UPDATE_COMMAND", ""); });
afterEach(() => { vi.unstubAllEnvs(); rmSync(root, { recursive: true, force: true }); });

/** A package folder as npm or a checkout leaves it. */
function installed(folder: string, version: string): string {
  const at = path.join(root, folder);
  mkdirSync(path.join(at, "dist"), { recursive: true });
  writeFileSync(path.join(at, "package.json"), JSON.stringify({ name: "@phren/cli", version }));
  writeFileSync(path.join(at, "dist/index.js"), "");
  return at;
}
function link(bin: string, target: string) {
  mkdirSync(path.join(root, bin), { recursive: true });
  symlinkSync(target, path.join(root, bin, "phren"));
}
const pathOf = (...bins: string[]) => ({ PATH: bins.map(bin => path.join(root, bin)).join(path.delimiter) });

describe.skipIf(process.platform === "win32")("the phren commands on this computer", () => {
  it("finds the global package, the wrapper's target and this Node's own copy once each", () => {
    const brew = installed("brew/lib/node_modules/@phren/cli", "0.4.5"), node = installed("node/lib/node_modules/@phren/cli", "0.4.6");
    link("brew/bin", path.join(brew, "dist/index.js"));
    mkdirSync(path.join(root, "local"));
    writeFileSync(path.join(root, "local/phren"), `#!/bin/sh\n# PHREN_CLI_WRAPPER\nexec node '${path.join(brew, "dist/index.js")}' "$@"\n`);
    expect(installedCommands(pathOf("local", "brew/bin"), path.join(root, "node/bin/node"))).toEqual([
      { root: brew, version: "0.4.5", kind: "npm", prefix: path.join(root, "brew") }, { root: node, version: "0.4.6", kind: "npm", prefix: path.join(root, "node") }]);
  });

  it("tells a checkout and another package manager from npm, and skips npx's throwaway copy", () => {
    link("a", path.join(installed("src/packages/cli", "0.4.5"), "dist/index.js"));
    link("b", path.join(installed("pnpm/global/5/node_modules/@phren/cli", "0.4.5"), "dist/index.js"));
    link("c", path.join(installed(".npm/_npx/1/node_modules/@phren/cli", "0.4.5"), "dist/index.js"));
    expect(installedCommands(pathOf("a", "b", "c"), path.join(root, "none/bin/node")).map(command => command.kind)).toEqual(["checkout", "other"]);
  });
});

describe("updating the command with the Hook", () => {
  const command = (version: string, kind: "npm" | "other" | "checkout" = "npm") => ({ root: installed("p/lib/node_modules/@phren/cli", version), version, kind, prefix: path.join(root, "p") });

  it("installs the Hook's version where the older command is", async () => {
    const npm = vi.fn(async () => { installed("p/lib/node_modules/@phren/cli", "0.4.12"); return undefined; });
    expect(await updateCommands("0.4.12", { commands: [command("0.4.9")], npm })).toEqual([expect.stringContaining("updated from 0.4.9 to 0.4.12")]);
    expect(npm).toHaveBeenCalledWith(expect.arrayContaining(["install", "-g", "--prefix", path.join(root, "p"), "@phren/cli@0.4.12"]), expect.anything());
  });

  it("never moves a command back, and leaves what npm does not own alone", async () => {
    const npm = vi.fn(async () => undefined);
    expect(await updateCommands("0.4.12", { commands: [command("0.4.12"), command("0.5.0")], npm })).toEqual([]);
    expect(await updateCommands("0.4.12", { commands: [command("0.4.9", "checkout"), command("0.4.9", "other")], npm }))
      .toEqual([expect.stringContaining("phren update"), expect.stringContaining("package manager")]);
    vi.stubEnv("PHREN_UPDATE_COMMAND", "off");
    expect(await updateCommands("0.4.12", { commands: [command("0.4.9")], npm })).toEqual([]);
    expect(npm).not.toHaveBeenCalled();
  });

  it("says what to run when npm fails or changes nothing", async () => {
    expect(await updateCommands("0.4.12", { commands: [command("0.4.9")], npm: async () => "npm error code EACCES" })).toEqual([expect.stringMatching(/still 0\.4\.9: npm error code EACCES.*npm install -g/)]);
    expect(await updateCommands("0.4.12", { commands: [command("0.4.9")], npm: async () => undefined })).toEqual([expect.stringContaining("npm changed nothing")]);
  });
});

it("names the side that is behind", () => {
  expect(compareVersions("0.4.10", "0.4.9")).toBeGreaterThan(0);
  expect(versionDrift("0.4.9", root)).toBeUndefined();
  writeFileSync(path.join(root, "installed.json"), JSON.stringify({ version: "0.4.11" }));
  expect(versionDrift("0.4.11", root)).toBeUndefined();
  expect(versionDrift("0.4.5", root)).toContain("npm install -g @phren/cli@0.4.11");
  expect(versionDrift("0.4.12", root)).toContain("phren bridge update");
});
