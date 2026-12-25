import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as vscode from "vscode";
import { handleWalkthroughChecks, runOnboardingIfNeeded } from "../src/onboarding";
import { applyExplicitSettings } from "../src/settingsSync";
import { fakeClient } from "./test-helpers";

function settings(explicit: Record<string, unknown>) {
  return { inspect: <T>(key: string) => ({ defaultValue: "default", globalValue: explicit[key] as T | undefined }) };
}

describe("applyExplicitSettings", () => {
  const client = () => fakeClient({ setConfig: vi.fn(async () => ({})), toggleHooks: vi.fn(async () => ({})) });

  it("changes nothing when every setting is at its default", async () => {
    const phren = client();
    await applyExplicitSettings(phren, settings({}), vi.fn());
    expect(phren.setConfig).not.toHaveBeenCalled();
    expect(phren.toggleHooks).not.toHaveBeenCalled();
  });

  it("applies what the user set through phren's own configuration, and goes on after a failure", async () => {
    const phren = client();
    vi.mocked(phren.setConfig).mockRejectedValueOnce(new Error("locked"));
    const onError = vi.fn();
    await applyExplicitSettings(phren, settings({ proactivityFindings: "low", findingSensitivity: "minimal", hooksEnabled: false }), onError);
    expect(onError).toHaveBeenCalledWith(expect.stringContaining("locked"));
    expect(phren.setConfig).toHaveBeenCalledWith("findingSensitivity", { level: "minimal" });
    expect(phren.toggleHooks).toHaveBeenCalledWith(false);
  });
});

describe("activation without an MCP registration", () => {
  let dir: string;
  beforeEach(() => {
    vi.clearAllMocks();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "phren-activation-"));
    // No Claude or VS Code Server config in this home.
    vi.stubEnv("HOME", path.join(dir, "home"));
    vi.stubEnv("USERPROFILE", path.join(dir, "home"));
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("is ready with a configured backend and store, and offers no setup", async () => {
    const runtime = { mcpServerPath: path.join(dir, "index.js"), storePath: path.join(dir, "store") };
    fs.writeFileSync(runtime.mcpServerPath, "");
    fs.mkdirSync(runtime.storePath);
    expect(await handleWalkthroughChecks(runtime)).toBe(true);

    await runOnboardingIfNeeded(vscode.workspace.getConfiguration("phren"), runtime, vscode.window.createOutputChannel("test"));
    expect(vscode.window.showInformationMessage).not.toHaveBeenCalledWith(expect.stringContaining("initialized"), expect.anything(), expect.anything());
  });
});
