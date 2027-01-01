import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { addStoreToRegistry } from "@phren/cli/client/store-registry";
import { analyzeAndCapture, createCaptureState } from "../memory/auto-capture.js";
import { fileSink } from "../session/persist.js";
import { buildChatMemory } from "../memory/chat.js";
import { createPhrenFindingTool } from "../tools/phren-finding.js";
import { buildPhrenContext } from "../memory/context.js";

/**
 * Project detection must match the CLI's own resolution: the store writes
 * `phren.project.yaml` with a `sourcePath:` key (NOT `project.yaml` with
 * `source:`, which a previous hand-rolled loop looked for).
 */
describe("buildPhrenContext project detection", () => {
  let storeDir: string;
  let sourceDir: string;
  let cwdSpy: ReturnType<typeof vi.spyOn>;
  const savedPhrenPath = process.env.PHREN_PATH;

  beforeEach(() => {
    storeDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "phren-store-")));
    sourceDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "phren-src-")));
    // findPhrenPath only accepts a PHREN_PATH that looks like a real store root.
    fs.writeFileSync(
      path.join(storeDir, "phren.root.yaml"),
      "version: 1\ninstallMode: shared\nsyncMode: managed-git\n",
    );
    const projectDir = path.join(storeDir, "myproj");
    fs.mkdirSync(projectDir, { recursive: true });
    fs.writeFileSync(path.join(projectDir, "FINDINGS.md"), "# Findings\n");
    fs.writeFileSync(
      path.join(projectDir, "phren.project.yaml"),
      `sourcePath: ${sourceDir}\n`,
    );
    process.env.PHREN_PATH = storeDir;
  });

  afterEach(() => {
    cwdSpy?.mockRestore();
    vi.unstubAllEnvs();
    if (savedPhrenPath === undefined) delete process.env.PHREN_PATH;
    else process.env.PHREN_PATH = savedPhrenPath;
    fs.rmSync(storeDir, { recursive: true, force: true });
    fs.rmSync(sourceDir, { recursive: true, force: true });
  });

  function mockCwd(dir: string): void {
    cwdSpy = vi.spyOn(process, "cwd").mockReturnValue(dir);
  }

  async function launchedContext() {
    const team = path.join(storeDir, ".team");
    for (const [root, tag] of [[storeDir, "personal"], [team, "shared"]]) {
      const project = path.join(root, "shop");
      fs.mkdirSync(project, { recursive: true });
      fs.writeFileSync(path.join(project, "phren.project.yaml"), JSON.stringify({ sourcePath: sourceDir }));
      fs.writeFileSync(path.join(project, "truths.md"), `- ${tag} truth\n`);
      fs.writeFileSync(path.join(project, "summary.md"), `${tag} summary\n`);
      fs.writeFileSync(path.join(project, "FINDINGS.md"), `# Findings\n\n## 2026-01-01\n\n- ${tag} finding about checkout routing\n`);
    }
    fs.mkdirSync(path.join(storeDir, "global"));
    fs.writeFileSync(path.join(storeDir, "global/truths.md"), "- main global rule\n");
    addStoreToRegistry(storeDir, { name: "team", id: "bbbb2222", role: "team", path: team, sync: "managed-git" });
    vi.stubEnv("PHREN_LAUNCH_PROJECT", "team/shop");
    mockCwd(sourceDir);
    return (await buildPhrenContext())!;
  }

  it("keeps a launched quick chat's log and global rules at home and only reads its namesake's own memory", async () => {
    const ctx = await launchedContext();
    const memory = buildChatMemory(ctx);
    for (const text of ["shared truth", "shared summary", "shared finding", "main global rule"]) expect(memory).toContain(text);
    expect(memory).not.toContain("personal");
    fileSink(ctx.phrenPath, "chat")("{}");
    expect(fs.existsSync(path.join(storeDir, ".sessions/session-chat.events.jsonl"))).toBe(true);
  });

  it("routes a launched agent's implicit finding to the selected shop", async () => {
    const ctx = await launchedContext();
    const tool = createPhrenFindingTool(ctx);
    const finding = "Checkout retries require a fresh warehouse reservation before packaging.";
    const result = await tool.execute({ finding });
    expect(result.is_error, result.output).toBeFalsy();
    const contents = (dir: string) => fs.readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter(entry => entry.isFile()).map(entry => fs.readFileSync(path.join(entry.parentPath, entry.name), "utf8")).join("\n");
    expect(contents(path.join(storeDir, ".team/shop"))).toContain(finding);
    expect(contents(path.join(storeDir, "shop"))).not.toContain(finding);
  });

  it.each([true, false])("captures inside a worktree package (registered parent: %s)", async parent => {
    const repo = path.join(sourceDir, "repo");
    const shop = path.join(repo, "packages/shop");
    fs.mkdirSync(shop, { recursive: true });
    if (parent) fs.writeFileSync(path.join(storeDir, "myproj/phren.project.yaml"), JSON.stringify({ sourcePath: repo }));
    else fs.writeFileSync(path.join(storeDir, "myproj/phren.project.yaml"), "{}");
    fs.mkdirSync(path.join(storeDir, "shop"));
    fs.writeFileSync(path.join(storeDir, "shop/phren.project.yaml"), JSON.stringify({ sourcePath: shop }));
    const linked = path.join(sourceDir, "linked");
    const sub = path.join(linked, "packages/shop/src");
    fs.mkdirSync(sub, { recursive: true });
    fs.writeFileSync(path.join(linked, ".git"), `gitdir: ${repo}/.git/worktrees/linked\n`);
    mockCwd(sub);
    const ctx = (await buildPhrenContext())!;
    await analyzeAndCapture(ctx, "Cannot find module for warehouse inventory validation", createCaptureState());
    expect(ctx.project).toBe("shop");
    expect(fs.readFileSync(path.join(storeDir, "shop/FINDINGS.md"), "utf8")).toContain("warehouse inventory");
    expect(fs.readFileSync(path.join(storeDir, "myproj/FINDINGS.md"), "utf8")).not.toContain("warehouse inventory");
  });

  it("skips ambiguous automatic capture and warns once", async () => {
    await launchedContext();
    vi.stubEnv("PHREN_LAUNCH_PROJECT", "");
    fs.writeFileSync(path.join(storeDir, "myproj/phren.project.yaml"), "{}");
    const ctx = (await buildPhrenContext())!;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const state = createCaptureState();
      for (const name of ["inventory", "checkout"]) {
        expect(await analyzeAndCapture(ctx, `Cannot find module for warehouse ${name} validation`, state)).toBe(0);
      }
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0].join(" ")).toMatch(/personal\/shop.*team\/shop/);
      for (const dir of ["shop", ".team/shop"]) expect(fs.readFileSync(path.join(storeDir, dir, "FINDINGS.md"), "utf8")).not.toContain("warehouse");
    } finally { warn.mockRestore(); }
  });

  it("detects the project when cwd is the registered sourcePath", async () => {
    mockCwd(sourceDir);
    const ctx = await buildPhrenContext();
    expect(ctx).not.toBeNull();
    expect(ctx?.project).toBe("myproj");
  });

  it("detects the project from a subdirectory of the sourcePath", async () => {
    const sub = path.join(sourceDir, "packages", "web");
    fs.mkdirSync(sub, { recursive: true });
    mockCwd(sub);
    const ctx = await buildPhrenContext();
    expect(ctx?.project).toBe("myproj");
  });

  it("returns null project for an unrelated cwd", async () => {
    const elsewhere = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "phren-other-")));
    try {
      mockCwd(elsewhere);
      const ctx = await buildPhrenContext();
      expect(ctx?.project ?? null).toBeNull();
    } finally {
      fs.rmSync(elsewhere, { recursive: true, force: true });
    }
  });

  it("honors an explicit project override without detection", async () => {
    mockCwd(sourceDir);
    const ctx = await buildPhrenContext("override-proj");
    expect(ctx?.project).toBe("override-proj");
  });

  it("prefers the longest matching sourcePath for nested projects", async () => {
    const nestedSource = path.join(sourceDir, "nested");
    fs.mkdirSync(nestedSource, { recursive: true });
    const nestedDir = path.join(storeDir, "nestedproj");
    fs.mkdirSync(nestedDir, { recursive: true });
    fs.writeFileSync(path.join(nestedDir, "FINDINGS.md"), "# Findings\n");
    fs.writeFileSync(
      path.join(nestedDir, "phren.project.yaml"),
      `sourcePath: ${nestedSource}\n`,
    );
    mockCwd(nestedSource);
    const ctx = await buildPhrenContext();
    expect(ctx?.project).toBe("nestedproj");
  });
});
