import * as fs from "fs";
import * as path from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { syncSkillLinksForScope } from "../skill/files.js";
import { writeStoreRegistry } from "../store-registry.js";
import { initTestPhrenRoot, makeTempDir, writeFile } from "../test-helpers.js";
import { PhrenShell } from "./shell.js";

vi.mock("../skill/files.js", async (original) => ({
  ...await original<typeof import("../skill/files.js")>(),
  syncSkillLinksForScope: vi.fn(),
}));

async function typeKeys(shell: PhrenShell, keys: string): Promise<void> {
  for (const key of keys) await shell.handleRawKey(key);
}

describe("shell writes", () => {
  let tmp: ReturnType<typeof makeTempDir>;
  let root: string;

  beforeEach(() => {
    tmp = makeTempDir("phren-shell-writes-");
    root = path.join(tmp.path, "primary");
    vi.stubEnv("HOME", tmp.path);
    vi.stubEnv("USERPROFILE", tmp.path);
    initTestPhrenRoot(root);
    vi.stubEnv("PHREN_FEDERATION_PATHS", "");
    vi.clearAllMocks();
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    tmp.cleanup();
  });

  it.each([
    ["modified", "# App\n", "# App\nExternal paragraph\n"],
    ["created", undefined, "External paragraph\n"],
    ["created empty", undefined, ""],
    ["deleted", "", undefined],
  ] as const)("keeps the draft on :wq when AGENTS.md was %s", async (_change, original, external) => {
    const file = path.join(root, "app", "AGENTS.md");
    if (original !== undefined) writeFile(file, original);
    const shell = new PhrenShell(root, "");
    expect(shell.openEditor(file, "AGENTS.md", "claude")).toBe(true);
    await typeKeys(shell, "idraft\x1b");
    const draft = shell.editorState!.lines.slice();
    if (external === undefined) fs.unlinkSync(file);
    else writeFile(file, external);
    await typeKeys(shell, ":wq\r");

    expect(fs.existsSync(file) ? fs.readFileSync(file, "utf8") : undefined).toBe(external);
    expect(shell.mode).toBe("editor");
    expect(shell.editorState).toMatchObject({ lines: draft, dirty: true, message: expect.stringMatching(/changed/i) });
    expect(shell.popUndo()).toBe("Nothing to undo.");
  });

  it("uses the last successful :w as the baseline for the next save and undo", async () => {
    const file = path.join(root, "app", "AGENTS.md");
    const shell = new PhrenShell(root, "");
    shell.openEditor(file, "AGENTS.md", "claude");
    await typeKeys(shell, "ione\x1b:w\r");
    expect(fs.readFileSync(file, "utf8")).toBe("one\n");
    await typeKeys(shell, "itwo\x1b:wq\r");
    expect(shell.mode).toBe("navigate");
    expect(fs.readFileSync(file, "utf8")).toContain("two");
    shell.popUndo();
    expect(fs.readFileSync(file, "utf8")).toBe("one\n");
  });

  function teamShell(sync: "managed-git" | "pull-only") {
    const team = path.join(tmp.path, "team");
    writeFile(path.join(team, "app", "FINDINGS.md"), "# App\n\n## 2026-01-01\n\n- Team finding\n");
    writeStoreRegistry(root, {
      version: 1,
      stores: [
        { id: "aaa11111", name: "primary", path: root, role: "primary", sync: "managed-git" },
        { id: "bbb22222", name: "team", path: team, role: "team", sync },
      ],
    });
    const shell = new PhrenShell(root, "", undefined, { view: "Skills", project: "app" });
    return { team, shell };
  }

  it("creates and links a skill in the team project and keeps its findings visible", async () => {
    const { team, shell } = teamShell("managed-git");
    await typeKeys(shell, "ahelper\r");
    expect(fs.existsSync(path.join(root, "app"))).toBe(false);
    expect(fs.readFileSync(path.join(team, "app", "skills", "helper.md"), "utf8")).toContain("# helper");
    expect(syncSkillLinksForScope).toHaveBeenCalledWith(team, "app");
    shell.setView("Findings");
    expect(shell.getListItems().map((item) => item.text)).toEqual(["Team finding"]);
  });

  it("rebuilds links in the same team store after editing skill frontmatter", async () => {
    const { team, shell } = teamShell("managed-git");
    const file = path.join(team, "app", "skills", "helper.md");
    writeFile(file, "---\nname: helper\ndescription: sample\n---\n# Helper\n");
    await typeKeys(shell, "EjjA text\x1b:wq\r");
    expect(fs.readFileSync(file, "utf8")).toContain("description: sample text");
    expect(syncSkillLinksForScope).toHaveBeenCalledWith(team, "app");
  });

  it("keeps the skill name without writing to either store for a pull-only project", async () => {
    const { team, shell } = teamShell("pull-only");
    await typeKeys(shell, "ahelper\r");
    expect(fs.existsSync(path.join(root, "app"))).toBe(false);
    expect(fs.existsSync(path.join(team, "app", "skills"))).toBe(false);
    expect(syncSkillLinksForScope).not.toHaveBeenCalled();
    expect(shell.inputBuffer).toBe("helper");
  });
});
