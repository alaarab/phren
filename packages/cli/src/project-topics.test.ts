import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "fs";
import * as path from "path";
import { makeTempDir } from "./test-helpers.js";
import { getBuiltinTopicConfig, getBuiltinTopics, pinProjectTopicSuggestion, readProjectTopics, suggestTopics, topicConfigProblem, writeProjectTopics } from "./project-topics.js";

let tmpDir = "";
let tmpCleanup: (() => void) | undefined;

function makeProject(root: string, name: string, files: Record<string, string>): void {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  for (const [file, content] of Object.entries(files)) {
    const fullPath = path.join(dir, file);
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    fs.writeFileSync(fullPath, content);
  }
}

beforeEach(() => {
  ({ path: tmpDir, cleanup: tmpCleanup } = makeTempDir("phren-project-topics-"));
});

afterEach(() => {
  tmpCleanup?.();
  tmpCleanup = undefined;
});

describe("builtin topic catalogs pass phren's own validator", () => {
  // Every shipped domain used to fail it: `phren init` wrote a topic-config.json
  // built from these catalogs, and every subsequent read rejected the file on a
  // cross-topic duplicate keyword and silently fell back to source:"default".
  // Per-project topics were dead on arrival for 4 of the 7 domains, and the
  // topics editor could not save phren's own defaults.
  const DOMAINS = ["software", "music", "game", "research", "writing", "creative", "other"];

  it.each(DOMAINS)("%s round-trips through write then read as custom", (domain) => {
    const project = `p-${domain}`;
    makeProject(tmpDir, project, {});
    // Exactly what ensureProjectScaffold persists on `phren init`.
    const shipped = getBuiltinTopicConfig(domain).map((topic) => ({
      slug: topic.name,
      label: topic.name,
      description: topic.description,
      keywords: topic.keywords,
    }));

    const written = writeProjectTopics(tmpDir, project, shipped);
    expect(written.ok, written.ok ? "" : written.error).toBe(true);

    const readBack = readProjectTopics(tmpDir, project);
    expect(readBack.source).toBe("custom");
    expect(readBack.error).toBeUndefined();
  });

  it.each(DOMAINS)("%s has no keyword owned by two topics", (domain) => {
    const owner = new Map<string, string>();
    const collisions: string[] = [];
    for (const topic of getBuiltinTopicConfig(domain)) {
      for (const keyword of topic.keywords ?? []) {
        const existing = owner.get(keyword);
        if (existing && existing !== topic.name) collisions.push(`"${keyword}": ${existing} vs ${topic.name}`);
        else owner.set(keyword, topic.name);
      }
    }
    expect(collisions).toEqual([]);
  });

  it("reports why a rejected topic-config.json is being ignored", () => {
    makeProject(tmpDir, "broken", {
      "topic-config.json": JSON.stringify({
        version: 1,
        domain: "software",
        topics: [
          { slug: "alpha", label: "Alpha", description: "a", keywords: ["shared"] },
          { slug: "beta", label: "Beta", description: "b", keywords: ["shared"] },
        ],
      }),
    });

    const result = readProjectTopics(tmpDir, "broken");
    expect(result.source).toBe("default");
    expect(result.error).toContain("Duplicate topic keyword");
    // What doctor's topic-configs check reports, without deriving anything.
    expect(topicConfigProblem(tmpDir, "broken")).toContain('Duplicate topic keyword: "shared"');
    expect(topicConfigProblem(tmpDir, "no-such-project")).toBeNull();
  });

  it("does not derive built-in topics for a project whose topic-config.json applies", () => {
    makeProject(tmpDir, "configured", {
      "FINDINGS.md": "# configured FINDINGS\n\n- OAuth token refresh loop under auth middleware\n",
      "topic-config.json": JSON.stringify({ version: 1, topics: [{ slug: "brewing", label: "Brewing", description: "b", keywords: ["ferment"] }] }),
    });
    expect(readProjectTopics(tmpDir, "configured").source).toBe("custom");
    expect(topicConfigProblem(tmpDir, "configured")).toBeNull();
    // Deriving them writes the topic cache.
    expect(fs.existsSync(path.join(tmpDir, ".runtime", "topic-cache.json"))).toBe(false);
  });
});

describe("project topic config", () => {
  it("reads topic-config entries using BuiltinTopic shape", () => {
    makeProject(tmpDir, "music", {
      "topic-config.json": JSON.stringify({
        version: 1,
        domain: "music",
        topics: [
          { name: "Composition", description: "Songwriting decisions.", keywords: ["composition", "melody"] },
        ],
      }, null, 2) + "\n",
    });

    const result = readProjectTopics(tmpDir, "music");
    expect(result.source).toBe("custom");
    expect(result.topics.map((topic) => topic.slug)).toEqual(["composition", "general"]);
  });

  it("falls back to built-in starter topics when config is missing", () => {
    makeProject(tmpDir, "demo", { "FINDINGS.md": "# demo FINDINGS\n" });
    const result = readProjectTopics(tmpDir, "demo");
    expect(result.source).toBe("default");
    expect(result.topics.some((topic) => topic.slug === "general")).toBe(true);
    expect(result.topics.some((topic) => topic.slug !== "general")).toBe(true);
  });

  it("rejects invalid topic definitions on write", () => {
    makeProject(tmpDir, "demo", { "FINDINGS.md": "# demo FINDINGS\n" });
    const invalidSlug = writeProjectTopics(tmpDir, "demo", [
      { slug: "!!!", label: "Bad", description: "", keywords: [] },
      { slug: "general", label: "General", description: "", keywords: [] },
    ]);
    expect(invalidSlug.ok).toBe(false);

    const duplicate = writeProjectTopics(tmpDir, "demo", [
      { slug: "rendering", label: "Rendering", description: "", keywords: ["shader"] },
      { slug: "rendering", label: "Rendering 2", description: "", keywords: ["frame"] },
      { slug: "general", label: "General", description: "", keywords: [] },
    ]);
    expect(duplicate.ok).toBe(false);

    const duplicateKeyword = writeProjectTopics(tmpDir, "demo", [
      { slug: "rendering", label: "Rendering", description: "", keywords: ["shader"] },
      { slug: "gameplay", label: "Gameplay", description: "", keywords: ["shader", "combat"] },
      { slug: "general", label: "General", description: "", keywords: [] },
    ]);
    expect(duplicateKeyword.ok).toBe(false);
  });

  it("reads custom project topics as the classification source of truth", () => {
    makeProject(tmpDir, "game", {
      "FINDINGS.md": [
        "# game FINDINGS",
        "",
        "## 2026-03-01",
        "",
        "- Shader compilation hitch on first frame",
        "- Combat pause state desync",
      ].join("\n"),
      "summary.md": "A game project focused on rendering and combat systems.",
    });
    const saved = writeProjectTopics(tmpDir, "game", [
      { slug: "rendering", label: "Rendering", description: "Graphics and frames", keywords: ["shader", "frame", "render"] },
      { slug: "gameplay", label: "Gameplay", description: "Combat and gameplay state", keywords: ["combat", "gameplay", "pause", "state"] },
      { slug: "general", label: "General", description: "Fallback", keywords: [] },
    ]);
    expect(saved.ok).toBe(true);

    const result = readProjectTopics(tmpDir, "game");
    expect(result.source).toBe("custom");
    expect(result.topics.map((topic) => topic.slug)).toEqual(["rendering", "gameplay", "general"]);
  });

  it("produces deterministic topic suggestions from project language", () => {
    makeProject(tmpDir, "game", {
      "AGENTS.md": "Rendering, shaders, frame timing, and combat gameplay all matter in this project.",
      "summary.md": "A game project with shader pipelines and combat systems.",
      "FINDINGS.md": [
        "# game FINDINGS",
        "",
        "## 2026-03-01",
        "",
        "- Shader compilation hitch on first frame",
        "- Combat gameplay state resets after pause",
      ].join("\n"),
    });
    const suggestions = suggestTopics(tmpDir, "game", [
      { slug: "general", label: "General", description: "Fallback", keywords: [] },
    ]);
    expect(suggestions.length).toBeGreaterThan(0);
    expect(suggestions.some((topic) => typeof topic.confidence === "number")).toBe(true);
    expect(suggestions.some((topic) => (topic.keywords || []).some((keyword) => keyword === "shader" || keyword === "combat"))).toBe(true);
  });

  it("uses the managed general topic doc as suggestion input", () => {
    makeProject(tmpDir, "game", {
      "reference/topics/general.md": [
        "# game - General",
        "",
        "<!-- phren:auto-topic slug=general -->",
        "",
        "## Archived 2026-03-01",
        "",
        "- Navmesh baking fails after terrain streaming",
        "- Navmesh rebuild hitches on large levels",
      ].join("\n"),
    });
    const suggestions = suggestTopics(tmpDir, "game", [
      { slug: "general", label: "General", description: "Fallback", keywords: [] },
    ]);
    expect(suggestions.some((topic) => topic.slug === "navmesh" || topic.keywords.includes("navmesh"))).toBe(true);
  });

  it("uses adaptive defaults when project content exists", () => {
    makeProject(tmpDir, "demo", {
      "AGENTS.md": "Auth, token lifecycle, and oauth flow; auth checks around jwt refresh.",
      "FINDINGS.md": "# demo FINDINGS\n\n- OAuth token refresh loop under auth middleware\n- JWT token expires before refresh\n",
      "reference/notes.md": "# Notes\n\nAuth middleware and token validation behavior.",
    });
    const topics = getBuiltinTopics(tmpDir, "demo");
    expect(topics.some((topic) => topic.slug === "auth")).toBe(true);
    expect(topics.some((topic) => topic.slug === "general")).toBe(true);
  });

  it("derives a project's topics once per input state, across processes, and again when an input changes", async () => {
    const auth = "- OAuth token refresh loop under auth middleware, jwt token auth refresh\n";
    makeProject(tmpDir, "kept", { "FINDINGS.md": `# kept FINDINGS\n\n${auth}` });
    const findings = path.join(tmpDir, "kept", "FINDINGS.md");
    const stamp = new Date(1_700_000_000_000);
    fs.utimesSync(findings, stamp, stamp);
    expect(getBuiltinTopics(tmpDir, "kept").some((topic) => topic.slug === "auth")).toBe(true);
    expect(fs.existsSync(path.join(tmpDir, ".runtime", "topic-cache.json"))).toBe(true);

    // Same size and mtime, different words: a fresh process (fresh module) answers from the cache file without
    // reading it. The rebuild cost this saves is ~1.1 s on a 17-project store.
    fs.writeFileSync(findings, `# kept FINDINGS\n\n${"- ".padEnd(auth.length - 1, "z")}\n`);
    fs.utimesSync(findings, stamp, stamp);
    vi.resetModules();
    const fresh = await import("./project-topics.js");
    expect(fresh.getBuiltinTopics(tmpDir, "kept").some((topic) => topic.slug === "auth")).toBe(true);

    // A new mtime is a new input state.
    fs.utimesSync(findings, stamp, new Date(stamp.getTime() + 5_000));
    expect(fresh.getBuiltinTopics(tmpDir, "kept").some((topic) => topic.slug === "auth")).toBe(false);
  });

  it("falls back to starter defaults when no content exists", () => {
    makeProject(tmpDir, "empty", {});
    const topics = getBuiltinTopics(tmpDir, "empty");
    expect(topics.some((topic) => topic.slug === "frontend")).toBe(true);
    expect(topics.some((topic) => topic.slug === "general")).toBe(true);
  });

  it("lets pinned topic suggestions override adaptive suggestions", () => {
    makeProject(tmpDir, "music", {
      "AGENTS.md": "This project talks about stems and arrangement.",
      "FINDINGS.md": "# music FINDINGS\n\n- Stem export breaks for arrangement revisions\n",
    });
    const pinResult = pinProjectTopicSuggestion(tmpDir, "music", {
      slug: "arrangement",
      label: "Arrangement",
      description: "Pinned override",
      keywords: ["arrangement", "stems"],
    });
    expect(pinResult.ok).toBe(true);
    const suggestions = suggestTopics(tmpDir, "music", [
      { slug: "general", label: "General", description: "Fallback", keywords: [] },
    ]);
    expect(suggestions.length).toBeGreaterThan(0);
    expect(suggestions[0].source).toBe("pinned");
    expect(suggestions[0].slug).toBe("arrangement");
    expect(suggestions[0].confidence).toBe(1);
  });
});
