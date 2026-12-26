import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveTopLevelInvocation, runTopLevelCommand } from "./entrypoint.js";
import * as shared from "./shared.js";
import { runBridge } from "./bridge/command.js";

vi.mock("./bridge/command.js", () => ({ runBridge: vi.fn() }));

const tempDirs: string[] = [];

function makePhrenRoot(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "phren-root-"));
  tempDirs.push(dir);
  fs.writeFileSync(
    path.join(dir, "phren.root.yaml"),
    "version: 1\ninstallMode: shared\nsyncMode: managed-git\n"
  );
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it.each(["update", "rollback"])("allows bridge %s only with an installed Hook on a storeless computer", async action => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "phren-standalone-"));
  tempDirs.push(home);
  const store = path.join(home, "store"), bridge = path.join(home, "bridge");
  const exit = process.exitCode;
  vi.stubEnv("HOME", home);
  vi.stubEnv("PHREN_PATH", store);
  vi.stubEnv("PHREN_BRIDGE_HOME", bridge);
  vi.spyOn(shared, "findPhrenPath").mockReturnValue(null);
  vi.spyOn(shared, "ensureFtsCacheRootPrivate").mockReturnValue(home);
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.mocked(runBridge).mockClear();
  try {
    await runTopLevelCommand(["bridge", action]);
    expect(runBridge).not.toHaveBeenCalled();
    fs.mkdirSync(bridge, { recursive: true });
    fs.writeFileSync(path.join(bridge, "installed.json"), '{"version":"0.2.13"}');
    await runTopLevelCommand(["bridge", action]);
    expect(runBridge).toHaveBeenCalledWith([action], expect.any(String));
    expect(fs.existsSync(path.join(store, ".config"))).toBe(false);
  } finally {
    process.exitCode = exit;
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  }
});

describe("resolveTopLevelInvocation", () => {
  it("routes empty argv to manage mode (interactive shell default)", () => {
    expect(resolveTopLevelInvocation([])).toEqual({ kind: "manage", argv: [] });
  });

  it.each([
    ["legacy management commands", ["search", "auth"]],
    ["unknown commands, for error handling", ["fix", "the", "login", "bug"]],
  ])("routes %s to manage mode", (_label, argv) => {
    expect(resolveTopLevelInvocation(argv)).toEqual({ kind: "manage", argv });
  });

  it("routes manage and mem aliases to manage mode", () => {
    expect(resolveTopLevelInvocation(["manage", "task", "list"])).toEqual({
      kind: "manage",
      argv: ["task", "list"],
    });
    expect(resolveTopLevelInvocation(["mem", "config", "show"])).toEqual({
      kind: "manage",
      argv: ["config", "show"],
    });
  });

  it("routes a phren root path to MCP mode", () => {
    const phrenRoot = makePhrenRoot();
    expect(resolveTopLevelInvocation([phrenRoot])).toEqual({
      kind: "mcp",
      phrenArg: phrenRoot,
    });
  });

  it("routes help and version flags to integrated top-level views", () => {
    expect(resolveTopLevelInvocation(["--help"])).toEqual({ kind: "help" });
    expect(resolveTopLevelInvocation(["--version"])).toEqual({ kind: "version" });
  });

  it("routes --help with a topic the same way as help with a topic", () => {
    expect(resolveTopLevelInvocation(["--help", "all"])).toEqual({ kind: "manage", argv: ["--help", "all"] });
    expect(resolveTopLevelInvocation(["-h", "all"])).toEqual({ kind: "manage", argv: ["-h", "all"] });
    expect(resolveTopLevelInvocation(["help", "all"])).toEqual({ kind: "manage", argv: ["help", "all"] });
  });
});
