/**
 * What a very long chat costs the Hook: opening it, paging back, following it.
 *
 *   pnpm exec tsx scripts/bench-long-chat.ts [--entries 106000] [--megabytes 460]
 *     [--file <sample.jsonl>] [--runs 3] [--json] [--pages <dir>] [--only open]
 *     [--limit-first-ms 200] [--limit-memory-mb 150]
 *
 * Generates an invented Claude Code transcript (or reuses --file, which it
 * writes when missing) and runs every scenario in a fresh process, so each
 * starts with empty caches as a restarted Hook does. The file itself is in the
 * system's file cache. `--pages` also writes the frames a phone receives, for
 * measuring an app's parsing. It never talks to a running Hook.
 *
 * The --limit options make it a check: it fails when the chat's first page,
 * with nothing remembered or from saved positions, takes longer or opening it
 * needs more memory. A chat's size must not decide how it opens.
 *
 * stall is the longest time the process could not serve anything else.
 */
import { execFile } from "node:child_process";
import { appendFile, constants, copyFile, mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { loadavg, tmpdir } from "node:os";
import * as path from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";
import { writeLongTranscript } from "../packages/cli/src/bridge/__fixtures__/long-transcript.js";
import { claudeInputState } from "../packages/cli/src/bridge/claude-input-state.js";
import { claudeChildAgents } from "../packages/cli/src/bridge/transcript-claude.js";
import { withTranscriptIndex } from "../packages/cli/src/bridge/transcript-index.js";
import { conversationNamedPaths, TranscriptReader } from "../packages/cli/src/bridge/transcripts.js";

const SESSION = "00000000-0000-4000-8000-000000001153";
type Measures = Record<string, number>;
const round = (value: number) => Math.round(value * 100) / 100;
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** Run `work`, adding its wall time, CPU time and longest stall to `into`. */
async function timed<T>(into: Measures, name: string, work: () => Promise<T>): Promise<T> {
  const delay = monitorEventLoopDelay({ resolution: 1 }); delay.enable();
  await pause(5); delay.reset();
  const cpu = process.cpuUsage(), started = performance.now();
  const value = await work();
  into[`${name} ms`] = round(performance.now() - started);
  const used = process.cpuUsage(cpu);
  into[`${name} cpu ms`] = round((used.user + used.system) / 1_000);
  await pause(5); delay.disable();
  into[`${name} stall ms`] = round(delay.max / 1e6);
  return value;
}
const frame = (page: object, type: string) => JSON.stringify({ ...page, type, source: "claude", session: SESSION });
/** What the stream does before it sends its first frame. */
async function open(file: string) {
  const reader = new TranscriptReader(file, "claude");
  const page = await reader.read();
  await claudeInputState(file);
  return { reader, page };
}

const scenarios: Record<string, (file: string, pages?: string) => Promise<Measures>> = {
  async index(file) {
    const out: Measures = {};
    await timed(out, "count lines", () => withTranscriptIndex(file, async (_handle, index) => index.lines));
    return out;
  },
  async open(file, pages) {
    const out: Measures = {};
    const { page } = await timed(out, "first frame", () => open(file));
    const data = frame(page, "backlog");
    if (pages) await writeFile(path.join(pages, "backlog.json"), data);
    out["first frame bytes"] = Buffer.byteLength(data); out["first frame rows"] = page.entries.length;
    await timed(out, "reopen", () => open(file));
    return out;
  },
  /** A Hook that has read this chat before and was restarted since. */
  async restarted(file) {
    const out: Measures = {};
    await timed(out, "first frame after a restart", () => open(file));
    return out;
  },
  /** A phone asks for the chat's sub-agents as it opens the chat. */
  async together(file) {
    const out: Measures = {};
    const started = performance.now(); let first = 0;
    await timed(out, "chat and sub-agents", () => Promise.all([
      open(file).then(() => { first = performance.now() - started; }), claudeChildAgents(file, SESSION),
    ]));
    out["first frame beside sub-agents ms"] = round(first - 5);
    return out;
  },
  async agents(file) {
    const out: Measures = {};
    await timed(out, "sub-agents", () => claudeChildAgents(file, SESSION));
    await timed(out, "sub-agents again", () => claudeChildAgents(file, SESSION));
    return out;
  },
  /** The background count that lets prompts carry their identity. */
  async identities(file) {
    const out: Measures = {};
    await open(file);
    await timed(out, "prompt identities", async () => {
      const last = await withTranscriptIndex(file, async (_handle, index) => index.lines);
      for (let tries = 0; tries < 6_000; tries++) {
        const page = await new TranscriptReader(file, "claude").read(last);
        if (page.entries.some(entry => entry.promptEntryId)) return;
        await pause(20);
      }
      throw new Error("Prompt identities never settled");
    });
    return out;
  },
  async scroll(file, pages) {
    const out: Measures = {};
    const { reader, page } = await open(file);
    let before = page.startLine, bytes = 0, rows = 0, slowest = 0;
    const count = 30;
    await timed(out, "30 older pages", async () => {
      for (let i = 0; i < count; i++) {
        const started = performance.now();
        const older = await reader.read(before);
        slowest = Math.max(slowest, performance.now() - started);
        const data = frame(older, "older"); bytes += Buffer.byteLength(data); rows += older.entries.length; before = older.startLine;
        if (pages) await writeFile(path.join(pages, `older-${String(i).padStart(2, "0")}.json`), data);
      }
    });
    out["slowest older page ms"] = round(slowest);
    out["older page bytes"] = Math.round(bytes / count); out["older page rows"] = Math.round(rows / count);
    return out;
  },
  /** The stream's work per 500 ms tick, with and without a new entry. */
  async follow(file) {
    const out: Measures = {};
    const { reader } = await open(file); await claudeChildAgents(file, SESSION);
    // Outlast the background count, so it is not billed to these ticks.
    let quiet = false;
    while (!quiet) { const cpu = process.cpuUsage(); await pause(300); const used = process.cpuUsage(cpu); quiet = used.user + used.system < 20_000; }
    const ticks = 200;
    await timed(out, "200 idle ticks", async () => { for (let i = 0; i < ticks; i++) await reader.read(); });
    let bytes = 0;
    await timed(out, "200 new entries", async () => {
      for (let i = 0; i < ticks; i++) {
        await appendFile(file, `${JSON.stringify({ type: "assistant", uuid: `new-${i}`, timestamp: new Date().toISOString(), message: { id: `new-${i}`, role: "assistant", content: [{ type: "text", text: `New entry ${i}. ${"word ".repeat(100)}` }] } })}\n`);
        const page = await reader.read(); bytes += Buffer.byteLength(frame(page, "append"));
        await claudeChildAgents(file, SESSION);
      }
    });
    out["new entry bytes"] = Math.round(bytes / ticks);
    return out;
  },
  async "named paths"(file) {
    const out: Measures = {};
    await timed(out, "paths named in the chat", () => conversationNamedPaths(file, "claude", "/sample/project"));
    return out;
  },
};

const { values } = parseArgs({ options: { entries: { type: "string", default: "106000" }, megabytes: { type: "string", default: "460" },
  "limit-first-ms": { type: "string" }, "limit-memory-mb": { type: "string" }, only: { type: "string" },
  file: { type: "string" }, runs: { type: "string", default: "3" }, json: { type: "boolean" }, pages: { type: "string" }, child: { type: "string" } } });

async function child(name: string, file: string) {
  const before = process.memoryUsage().rss;
  const measures = await scenarios[name](file, values.pages);
  (globalThis as { gc?: () => void }).gc?.();
  await pause(50);
  const after = process.memoryUsage();
  console.log(JSON.stringify({ ...measures, [`${name}: peak memory added MB`]: round((process.resourceUsage().maxRSS * 1_024 - before) / 1e6),
    [`${name}: heap kept MB`]: round(after.heapUsed / 1e6) }));
}

async function main() {
  const root = await mkdtemp(path.join(tmpdir(), "phren-long-chat-"));
  try {
    const sample = values.file ?? path.join(root, "sample.jsonl");
    if (!await stat(sample).catch(() => undefined)) await writeLongTranscript(sample, { entries: Number(values.entries), bytes: Number(values.megabytes) * 1e6 });
    if (values.pages) await mkdir(values.pages, { recursive: true });
    const results: Record<string, number[]> = {}, load = loadavg()[0];
    for (const name of Object.keys(scenarios).filter(name => !values.only || values.only.split(",").includes(name))) for (let round = 0; round < Number(values.runs); round++) {
      const file = path.join(root, `${SESSION}.jsonl`);
      await rm(file, { force: true }); await copyFile(sample, file, constants.COPYFILE_FICLONE);
      // Each scenario starts as a new Hook; only "restarted" finds what an earlier one saved.
      const bridge = path.join(root, "bridge"), env = { ...process.env, PHREN_BRIDGE_HOME: bridge };
      await rm(bridge, { recursive: true, force: true });
      const run = (scenario: string) => promisify(execFile)(process.execPath, ["--expose-gc", ...process.execArgv, fileURLToPath(import.meta.url),
        "--child", scenario, "--file", file, ...(values.pages ? ["--pages", values.pages] : [])], { maxBuffer: 1e7, env });
      if (name === "restarted") await run("index");
      const { stdout } = await run(name);
      for (const [key, value] of Object.entries(JSON.parse(stdout) as Measures)) (results[key] ??= []).push(value);
    }
    const median = Object.fromEntries(Object.entries(results).map(([key, list]) => [key, [...list].sort((a, b) => a - b)[Math.floor(list.length / 2)]]));
    if (values.json) console.log(JSON.stringify({ sampleBytes: (await stat(sample)).size, load: [load, loadavg()[0]], median }, null, 2));
    else {
      console.log(`Sample ${((await stat(sample)).size / 1e6).toFixed(0)} MB, load ${load.toFixed(1)} to ${loadavg()[0].toFixed(1)}, median of ${values.runs}`);
      for (const [key, value] of Object.entries(median)) console.log(`${key.padEnd(44)} ${value}`);
    }
    const over = (limit: string | undefined, keys: string[]) => limit === undefined ? [] : keys.filter(key => !(median[key] <= Number(limit))).map(key => `${key} is ${median[key]}, over ${limit}`);
    const failures = [...over(values["limit-first-ms"], ["first frame ms", "first frame after a restart ms"]),
      ...over(values["limit-memory-mb"], ["open: peak memory added MB", "restarted: peak memory added MB"])];
    if (failures.length) throw new Error(failures.join("; "));
  } finally { await rm(root, { recursive: true, force: true }); }
}

void (values.child ? child(values.child, values.file!) : main()).catch(error => { console.error(error); process.exitCode = 1; });
