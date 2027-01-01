import { afterEach, describe, expect, it, vi } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { spawn } from "child_process";
import { blockBody, inventedIdentifiers, KNOWS_END, KNOWS_START, NOW_END, NOW_START, digestTopic, mostMentioned, parseTopicBullets, readKnowsBlock, setTopicSummary, splitTopicFile, structuralNow, summarizeProject, summarizeTopicFile, upsertBlock } from "./summarize.js";
import * as paths from "../phren-paths.js";
import { writeRootManifest } from "../shared.js";

vi.mock("fs", async importOriginal => ({ ...await importOriginal<typeof import("fs")>() }));

// Lets one test stand in for the model; every other test reaches the real callLlm.
const llm = vi.hoisted(() => ({ answer: null as null | (() => Promise<string>) }));
vi.mock("./dedup.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./dedup.js")>();
  return { ...actual, callLlm: (...args: Parameters<typeof actual.callLlm>) => llm.answer ? llm.answer() : actual.callLlm(...args) };
});
afterEach(() => { llm.answer = null; });

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), "phren-sum-")); dirs.push(d); return d; };

function topicDoc(sections: Array<[string, string[]]>): string {
  const head = "# demo · api\n\n> Archived findings about the API layer.\n\n";
  return head + sections.map(([date, bullets]) => `## Archived ${date}\n\n${bullets.join("\n")}\n`).join("\n");
}

describe("parseTopicBullets", () => {
  it("reads bullets under archived sections with their date and tag, skipping the Now block", () => {
    const doc = topicDoc([["2026-03-01", ["- [pattern] RetryPolicy caps at five", "- [pitfall] Pool of 20 stalls <!-- fid:1 -->"]], ["2026-05-02", ["- plain bullet without a tag"]]]);
    const withNow = upsertBlock(doc, NOW_START, NOW_END, `${NOW_START}\n## Now\n\n- not a finding\n${NOW_END}`, "top");
    const bullets = parseTopicBullets(withNow);
    expect(bullets).toEqual([
      { date: "2026-03-01", tag: "pattern", text: "RetryPolicy caps at five" },
      { date: "2026-03-01", tag: "pitfall", text: "Pool of 20 stalls" },
      { date: "2026-05-02", tag: "untagged", text: "plain bullet without a tag" },
    ]);
  });
});

describe("digest and structural paragraph", () => {
  it("counts, spans, names what recurs, and quotes the newest", () => {
    const bullets = parseTopicBullets(topicDoc([
      ["2026-03-01", ["- [pattern] RetryPolicy wraps calls", "- [pattern] RetryPolicy caps at five", "- [bug] `azure-storage-blob` is dead weight"]],
      ["2026-06-01", ["- [pitfall] Rails 8 removed ActiveStorage azure service; RetryPolicy unaffected"]],
    ]));
    const d = digestTopic("api", "/x/api.md", bullets);
    expect(d.bullets).toBe(4);
    expect(d.tags).toEqual({ pattern: 2, bug: 1, pitfall: 1 });
    expect(d.first).toBe("2026-03-01");
    expect(d.last).toBe("2026-06-01");
    expect(d.mentioned[0]).toBe("RetryPolicy");
    const now = structuralNow(d);
    expect(now).toContain("4 findings, archived between 2026-03-01 and 2026-06-01: 2 patterns, 1 bug, 1 pitfall.");
    expect(now).toContain("Keeps coming back to RetryPolicy");
    expect(now).toContain("(1) Rails 8 removed ActiveStorage azure service");
  });

  it("pluralises tags like a person would", () => {
    const d = digestTopic("x", "/x.md", [
      { date: "2026-01-01", tag: "architecture", text: "a" }, { date: "2026-01-01", tag: "architecture", text: "b" },
      { date: "2026-01-01", tag: "code-quality", text: "c" }, { date: "2026-01-01", tag: "bug", text: "d" },
    ]);
    const now = structuralNow(d);
    expect(now).toContain("2 architecture notes, 1 code-quality note, 1 bug");
    expect(now).not.toContain("architectures");
  });

  it("does not count common words as things mentioned", () => {
    const bullets = [
      { date: "", tag: "x", text: "The Rails app uses RetryPolicy. NEVER skip it." },
      { date: "", tag: "x", text: "RetryPolicy again; the app ALWAYS retries." },
    ];
    // A name mentioned in two bullets counts; a word mentioned twice in one does not; shouting is not a name.
    expect(mostMentioned(bullets)).toEqual(["RetryPolicy"]);
  });
});

describe("upsertBlock", () => {
  it("inserts before the first section and replaces on the next run", () => {
    const doc = topicDoc([["2026-03-01", ["- [pattern] a"]]]);
    const once = upsertBlock(doc, NOW_START, NOW_END, `${NOW_START.replace("-->", "at=1 -->")}\n## Now\n\nfirst\n${NOW_END}`, "top");
    expect(once.indexOf("## Now")).toBeLessThan(once.indexOf("## Archived"));
    const twice = upsertBlock(once, NOW_START, NOW_END, `${NOW_START.replace("-->", "at=2 -->")}\n## Now\n\nsecond\n${NOW_END}`, "top");
    expect(twice).toContain("second");
    expect(twice).not.toContain("first");
    expect(twice.match(/## Now/g)).toHaveLength(1);
    expect(parseTopicBullets(twice)).toHaveLength(1);
  });
});

/**
 * Another process holds `file`'s lock; once told to go (the caller is about to
 * write), it waits a moment, writes `content` to the file and releases.
 */
async function writeUnderLock(file: string, content: string): Promise<{ exited: Promise<unknown> }> {
  const go = `${file}.go`;
  const child = spawn(process.execPath, ["-e", `
    const fs = require("fs");
    const [file, content, go] = process.argv.slice(1);
    fs.writeFileSync(file + ".lock", process.pid + "\\n" + Date.now(), { flag: "wx" });
    const poll = setInterval(() => {
      if (!fs.existsSync(go)) return;
      clearInterval(poll);
      setTimeout(() => { fs.writeFileSync(file, content); fs.unlinkSync(file + ".lock"); }, 200);
    }, 5);
  `, file, content, go], { stdio: "ignore", timeout: 10000 });
  const exited = new Promise((resolve) => child.on("exit", resolve));
  const deadline = Date.now() + 5000;
  while (!fs.existsSync(`${file}.lock`) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
  expect(fs.existsSync(`${file}.lock`)).toBe(true);
  fs.writeFileSync(go, "");
  return { exited };
}

describe("topic writes under another writer's lock", () => {
  it("setTopicSummary keeps a finding archived while it waited for the lock", async () => {
    const dir = tmp();
    const file = path.join(dir, "api.md");
    fs.writeFileSync(file, topicDoc([["2026-03-01", ["- [pattern] RetryPolicy caps at five"]]]));
    const { exited } = await writeUnderLock(file, topicDoc([["2026-03-01", ["- [pattern] RetryPolicy caps at five"]], ["2026-03-02", ["- [bug] Pool stalls under load"]]]));

    const result = setTopicSummary(file, "RetryPolicy caps at five retries, according to the archived findings for this topic.");
    await exited;

    expect(result.ok).toBe(true);
    const content = fs.readFileSync(file, "utf8");
    expect(content).toContain("- [bug] Pool stalls under load");
    expect(content).toContain("## Now");
  });

  it("splitTopicFile keeps a removal made in the older file while it waited for that file's lock", async () => {
    const dir = tmp();
    const file = path.join(dir, "api.md");
    const olderFile = path.join(dir, "api.older.md");
    fs.writeFileSync(olderFile, "# demo · api (older archive)\n\n## Archived 2025-12-01\n\n- [pattern] Rejected later\n- [pattern] Still wanted\n");
    fs.writeFileSync(file, topicDoc([["2026-01-01", ["- [pattern] a", "- [pattern] b"]], ["2026-02-01", ["- [pattern] c", "- [pattern] d"]]]));
    // A review rejection removes one older bullet while the split is waiting.
    const { exited } = await writeUnderLock(olderFile, "# demo · api (older archive)\n\n## Archived 2025-12-01\n\n- [pattern] Still wanted\n");

    expect(splitTopicFile(file, 3)).toBe(olderFile);
    await exited;

    const older = fs.readFileSync(olderFile, "utf8");
    expect(older).not.toContain("Rejected later");
    expect(older).toContain("Still wanted");
    expect(older).toContain("- [pattern] a");
  });
});

it.each(["unchanged", "append", "edit"])("protects findings after an interrupted split (%s)", retry => {
  const file = path.join(tmp(), "api.md");
  const original = topicDoc([["2026-01-01", ["- Old <!-- fid:aaaaaaaa -->", "- Removed <!-- fid:dddddddd -->"]], ["2026-02-01", ["- New <!-- fid:bbbbbbbb -->"]]]);
  fs.writeFileSync(file, original);
  const write = paths.atomicWriteText;
  const spy = vi.spyOn(paths, "atomicWriteText").mockImplementation((target, content) => {
    if (target === file) throw new Error("interrupted");
    write(target, content);
  });
  try {
    expect(() => splitTopicFile(file, 1)).toThrow("interrupted");
  } finally {
    spy.mockRestore();
  }
  expect(fs.readFileSync(file, "utf8")).toBe(original);
  if (retry === "edit") {
    const archive = path.join(path.dirname(file), "api.older.md");
    const edited = fs.readFileSync(archive, "utf8").replace("- Removed <!-- fid:dddddddd -->\n", "");
    fs.writeFileSync(archive, edited);
    expect(() => splitTopicFile(file, 1)).toThrow(/overlap/i);
    expect(fs.readFileSync(archive, "utf8")).toBe(edited);
    expect(fs.readFileSync(file, "utf8")).toBe(original);
    return;
  }
  const extra = retry === "append" ? "\n## Archived 2026-03-01\n\n- Latest <!-- fid:cccccccc -->\n" : "";
  if (extra) fs.appendFileSync(file, extra);
  const before = original + extra;
  const older = splitTopicFile(file, 1)!;
  const combined = fs.readFileSync(older, "utf8") + fs.readFileSync(file, "utf8");
  expect(combined.match(/fid:\w+/g)).toEqual(before.match(/fid:\w+/g));
});

describe("splitTopicFile", () => {
  it("moves the oldest sections out once the file passes the cap, keeping the newest", () => {
    const dir = tmp();
    const file = path.join(dir, "api.md");
    const sections: Array<[string, string[]]> = [];
    for (let m = 1; m <= 6; m++) sections.push([`2026-0${m}-01`, Array.from({ length: 100 }, (_, i) => `- [pattern] month ${m} item ${i}`)]);
    fs.writeFileSync(file, topicDoc(sections));
    const older = splitTopicFile(file, 350);
    expect(older).toBe(path.join(dir, "api.older.md"));
    const kept = parseTopicBullets(fs.readFileSync(file, "utf8"));
    const moved = parseTopicBullets(fs.readFileSync(older!, "utf8"));
    expect(kept).toHaveLength(300);
    expect(moved).toHaveLength(300);
    expect(kept[0].date).toBe("2026-04-01");
    expect(moved[0].date).toBe("2026-01-01");
    expect(kept.length + moved.length).toBe(600);
    expect(splitTopicFile(file, 350)).toBeNull();
  });
});

describe("summarizeTopicFile", () => {
  it("writes a Now block, leaves the bullets alone, and skips an unchanged file next time", async () => {
    const dir = tmp();
    const file = path.join(dir, "api.md");
    fs.writeFileSync(file, topicDoc([["2026-03-01", ["- [pattern] RetryPolicy caps at five"]]]));
    const t0 = new Date("2026-09-05T10:00:00Z");
    const first = await summarizeTopicFile(file, "api", { now: () => t0 });
    expect(first.updated).toBe(true);
    const content = fs.readFileSync(file, "utf8");
    expect(content).toContain("## Now");
    expect(content).toContain("1 finding, archived on 2026-03-01: 1 pattern.");
    expect(parseTopicBullets(content)).toHaveLength(1);
    const again = await summarizeTopicFile(file, "api", { now: () => new Date("2026-09-05T11:00:00Z") });
    expect(again.updated).toBe(false);
    expect(again.now).toContain("1 finding, archived");
    const forced = await summarizeTopicFile(file, "api", { force: true, now: () => new Date("2026-09-05T12:00:00Z") });
    expect(forced.updated).toBe(true);
  });
});

describe("summarizeTopicFile with a model", () => {
  it("keeps a finding archived into the topic while the model was answering", async () => {
    const dir = tmp();
    const file = path.join(dir, "api.md");
    fs.writeFileSync(file, topicDoc([["2026-03-01", ["- [pattern] RetryPolicy caps at five"]]]));
    let calls = 0;
    llm.answer = async () => {
      // Another process archives a finding into this topic mid-generation, once.
      if (calls++ === 0) fs.appendFileSync(file, "\n## Archived 2026-03-02\n\n- [bug] Pool stalls under load\n");
      return "RetryPolicy caps at five retries, and the pool stalls under load according to the archived findings.";
    };
    const result = await summarizeTopicFile(file, "api", { llm: true, now: () => new Date("2026-09-05T10:00:00Z") });
    const content = fs.readFileSync(file, "utf8");
    expect(content).toContain("- [bug] Pool stalls under load");
    expect(content).toContain("## Now");
    expect(result.bullets).toBe(2);
    expect(calls).toBe(2);
  });
});

describe("summarizeProject", () => {
  it("rechecks the summary after an editor saves during the read", async () => {
    const dir = tmp();
    writeRootManifest(dir, { version: 1, installMode: "shared", syncMode: "managed-git" });
    const file = path.join(dir, "demo", "summary.md");
    fs.mkdirSync(path.dirname(file));
    fs.writeFileSync(file, "# demo\n");
    const read = fs.readFileSync;
    const spy = vi.spyOn(fs, "readFileSync").mockImplementation(((...args: Parameters<typeof read>) => {
      const content = read(...args);
      if (args[0] === file) {
        spy.mockRestore();
        fs.appendFileSync(file, "\nEditor saved.\n");
      }
      return content;
    }) as typeof read);
    try {
      await summarizeProject(dir, "demo");
    } finally {
      spy.mockRestore();
    }
    const summary = fs.readFileSync(file, "utf8");
    expect(summary).toContain("Editor saved.");
    expect(summary).toContain("## What phren knows");
  });

  it("refreshes the generated block after a competing summary edit", async () => {
    const dir = tmp();
    writeRootManifest(dir, { version: 1, installMode: "shared", syncMode: "managed-git" });
    const file = path.join(dir, "demo", "summary.md");
    fs.mkdirSync(path.dirname(file));
    fs.writeFileSync(file, "# demo\n");
    const { exited } = await writeUnderLock(file, "# demo\n\nNew paragraph.\n");
    await summarizeProject(dir, "demo");
    await exited;
    const summary = fs.readFileSync(file, "utf8");
    expect(summary).toContain("New paragraph.");
    expect(summary).toContain("## What phren knows");
  });

  it("writes What phren knows into summary.md and the hook can read it back", async () => {
    const dir = tmp();
    writeRootManifest(dir, { version: 1, installMode: "shared", syncMode: "managed-git" });
    const proj = path.join(dir, "demo");
    fs.mkdirSync(path.join(proj, "reference", "topics"), { recursive: true });
    fs.writeFileSync(path.join(proj, "FINDINGS.md"), "# demo\n\n## 2026-09-01\n\n- [pattern] live one\n- [pitfall] live two\n");
    fs.writeFileSync(path.join(proj, "tasks.md"), "# demo\n\n## Active\n\n## Queue\n\n- [ ] ship\n- [ ] test\n\n## Done\n\n- [x] old\n");
    fs.writeFileSync(path.join(proj, "summary.md"), "# demo\n\nA demo project.\n");
    fs.writeFileSync(path.join(proj, "reference", "topics", "api.md"), topicDoc([["2026-03-01", ["- [pattern] RetryPolicy caps at five", "- [bug] Pool stalls"]]]));
    const result = await summarizeProject(dir, "demo", { now: () => new Date("2026-09-05T10:00:00Z") });
    expect(result.summaryUpdated).toBe(true);
    expect(result.topics.map((t) => t.slug)).toContain("api");
    const summary = fs.readFileSync(path.join(proj, "summary.md"), "utf8");
    expect(summary.startsWith("# demo\n\nA demo project.")).toBe(true); // nothing above the block touched
    expect(summary).toContain("## What phren knows");
    expect(summary).toContain("2 active findings, 2 archived across 1 topic.");
    expect(summary).toContain("**api** — 2 findings, archived on 2026-03-01: 1 pattern, 1 bug.");
    const knows = readKnowsBlock(dir, "demo");
    expect(knows?.text).toContain("2 active findings");
    expect(knows?.text.startsWith("## What phren knows")).toBe(true);
    // Idempotent.
    const again = await summarizeProject(dir, "demo", { now: () => new Date("2026-09-05T10:05:00Z") });
    expect(again.summaryUpdated).toBe(false);
    expect(fs.readFileSync(path.join(proj, "summary.md"), "utf8").match(new RegExp(KNOWS_START.slice(0, 18), "g"))).toHaveLength(1);
  });
});

describe("summarizeProject with a model", () => {
  it("loads the store's .env so the LLM endpoint is seen, and falls back to structural when it does not answer", async () => {
    const dir = tmp();
    writeRootManifest(dir, { version: 1, installMode: "shared", syncMode: "managed-git" });
    fs.writeFileSync(path.join(dir, ".env"), "PHREN_LLM_ENDPOINT=http://127.0.0.1:9/v1\nPHREN_LLM_MODEL=none\n");
    const proj = path.join(dir, "demo");
    fs.mkdirSync(path.join(proj, "reference", "topics"), { recursive: true });
    fs.writeFileSync(path.join(proj, "summary.md"), "# demo\n");
    fs.writeFileSync(path.join(proj, "reference", "topics", "api.md"), topicDoc([["2026-03-01", ["- [pattern] RetryPolicy caps at five"]]]));
    const before = process.env.PHREN_LLM_ENDPOINT;
    delete process.env.PHREN_LLM_ENDPOINT;
    try {
      const result = await summarizeProject(dir, "demo", { llm: true, now: () => new Date("2026-09-05T10:00:00Z") });
      expect(process.env.PHREN_LLM_ENDPOINT).toBe("http://127.0.0.1:9/v1");
      expect(result.topics[0].now).toContain("1 finding, archived on 2026-03-01");
    } finally {
      if (before === undefined) delete process.env.PHREN_LLM_ENDPOINT; else process.env.PHREN_LLM_ENDPOINT = before;
    }
  });
});

describe("hand-written docs under reference/topics", () => {
  it("get no Now block, and lose one they were given", async () => {
    const dir = tmp();
    const file = path.join(dir, "cli-commands.md");
    fs.writeFileSync(file, "# CLI Commands\n\n```bash\nphren search <query>\n```\n\n## Notes\n\nNot an archive.\n");
    const first = await summarizeTopicFile(file, "cli-commands", { force: true });
    expect(first.updated).toBe(false);
    expect(fs.readFileSync(file, "utf8")).not.toContain("## Now");
    fs.writeFileSync(file, `# CLI Commands\n\n${NOW_START}\n## Now\n\nNothing archived under this topic yet.\n${NOW_END}\n\n## Notes\n\nNot an archive.\n`);
    const second = await summarizeTopicFile(file, "cli-commands", { force: true });
    expect(second.updated).toBe(true);
    const content = fs.readFileSync(file, "utf8");
    expect(content).not.toContain("## Now");
    expect(content).toContain("## Notes");
  });
});

describe("inventedIdentifiers", () => {
  it("flags names a paragraph uses that no finding mentions, and accepts names spelled as the findings spell them", () => {
    const bullets = [{ date: "2026-01-01", tag: "pattern", text: "RetryPolicy wraps outbound calls; see `retry.ts` and the phren-mcp server." }];
    expect(inventedIdentifiers("RetryPolicy is implemented in `retry.ts` for the phren-mcp server.", bullets)).toEqual([]);
    expect(inventedIdentifiers("The CLI is built on the `argparse` library and uses FastAPI.", bullets)).toEqual(["argparse", "FastAPI"]);
  });
});

describe("blocks after a union merge", () => {
  // The store merges markdown with git's union driver: two computers that both
  // rewrote a block leave both start lines behind.
  const merged = [
    "# example-project", "",
    "<!-- phren:now:start at=2026-10-07T04:11:45.917Z hash=c550b8faedff -->",
    "<!-- phren:now:start at=2026-10-08T05:49:15.386Z hash=c550b8faedff -->",
    "## Now", "", "3 findings, archived between 2026-09-06 and 2026-10-06.",
    "<!-- phren:now:end -->", "", "## 2026-10-06", "- a finding", "",
  ].join("\n");

  it("reads the body without markers or the heading", () => {
    expect(blockBody(merged, NOW_START, NOW_END)).toBe("3 findings, archived between 2026-09-06 and 2026-10-06.");
  });

  it("heals the duplicate on the next write", () => {
    const next = upsertBlock(merged, NOW_START, NOW_END, `${NOW_START.replace("-->", "at=3 -->")}\n## Now\n\nfresh\n${NOW_END}`, "top");
    expect(next.match(/phren:now:start/g)).toHaveLength(1);
    expect(next).toContain("- a finding");
  });

  it("injects only the newest What phren knows block", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "phren-knows-merge-"));
    fs.mkdirSync(path.join(dir, "proj"), { recursive: true });
    writeRootManifest(dir, { version: 1, installMode: "shared", syncMode: "managed-git" });
    fs.writeFileSync(path.join(dir, "proj", "summary.md"), [
      "# proj", "",
      KNOWS_START.replace("-->", "at=2026-10-10T03:41:30.192Z -->"), "## What phren knows", "", "- 20 active findings.",
      KNOWS_START.replace("-->", "at=2026-10-10T00:59:58.834Z -->"), "## What phren knows", "", "- 20 active findings, 62 open tasks.",
      KNOWS_END, "",
    ].join("\n"));
    const knows = readKnowsBlock(dir, "proj");
    expect(knows?.text).not.toContain("phren:knows:start");
    // The newest block (03:41) wins even though union merge left it above the older one.
    expect(knows?.text).toContain("- 20 active findings.");
    expect(knows?.text).not.toContain("62 open tasks");
    expect(knows?.text.startsWith("## What phren knows")).toBe(true);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

