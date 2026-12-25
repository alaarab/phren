// What the Hook spends while nothing happens, counted rather than timed: it
// runs all day, so a read repeated per pane or per tick is battery.
import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import type * as FsPromises from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const opened = vi.hoisted(() => ({ lstat: [] as string[], readFile: [] as string[] }));
vi.mock("node:fs/promises", async original => {
  const actual = await original<typeof FsPromises>();
  return { ...actual,
    lstat: (file: string, ...rest: []) => { opened.lstat.push(String(file)); return actual.lstat(file, ...rest); },
    readFile: (file: string, ...rest: []) => { opened.readFile.push(String(file)); return actual.readFile(file, ...rest); } };
});

import { bindingPath } from "./agent-hook-stores.js";
import { FanoutMessages } from "./fanout-messages.js";
import { fanoutChildren } from "./fanouts.js";
import { paneIdentity, resetSharedHerdrState, snapshot, validateTarget } from "./herdr.js";
import { resetPaneStatus } from "./pane-status.js";
import { objects } from "./protocol.js";
import { sharedReads } from "./shared-reads.js";
import { resetTmuxBinary, setTmuxDeps, tmuxTerminal } from "./terminal-tmux.js";
import { TranscriptReader } from "./transcripts.js";
import { withTranscriptIndex } from "./transcript-index.js";

const PANES = 40;
const uuid = (n: number) => `aaaaaaaa-1111-4111-8111-${String(n).padStart(12, "0")}`;
/** Outside any real PID, so Linux's /proc read finds nothing. */
const pid = (n: number) => 90_000_000 + n;
let root: string, restore: (() => void) | undefined;
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "phren-idle-cost-"));
  vi.stubEnv("PHREN_BRIDGE_HOME", path.join(root, "bridge"));
});
afterEach(async () => {
  restore?.(); restore = undefined;
  resetPaneStatus(); resetSharedHerdrState(); resetTmuxBinary(); vi.unstubAllEnvs();
  opened.lstat.length = 0; opened.readFile.length = 0;
  await rm(root, { recursive: true, force: true });
});

function fakeTmux() {
  const spawned = { panes: 0, ps: 0 }, state = { pids: Array.from({ length: PANES }, (_, n) => pid(n)) };
  restore = setTmuxDeps({
    binary: () => "/usr/bin/tmux", sockets: async () => [], sleep: async () => {},
    processes: async () => { spawned.ps++; return state.pids.map((id, n) => `${id} ${id} ${id} pts/${n} claude`).join("\n"); },
    run: async (_socket, args) => {
      if (args[0] !== "list-panes") return "";
      spawned.panes++;
      return state.pids.map((_, n) => ["$1", "work", "1", "1", `@${n}`, "claude", "1", `%${n}`, `${n + 100}`, `/dev/pts/${n}`, "1", "/repo", "claude", "", "", ""].join("\t")).join("\n");
    },
  });
  return { spawned, state };
}
async function bind(n: number, session: string, foreground: number) {
  const file = bindingPath("tmux", `p${n}`);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify({ terminal: `p${n}:${n + 100}`, source: "claude", pids: [foreground], session, event: "Stop" }));
}

describe("tmux panes", () => {
  it("resolves every pane's conversation from the snapshot's own process list", async () => {
    const { spawned } = fakeTmux();
    for (let n = 0; n < PANES; n++) await bind(n, uuid(n), pid(n));
    const panes = objects((await snapshot("tmux")).panes);
    // One after another, as the activity tick walks them.
    for (let n = 0; n < PANES; n++) expect(await paneIdentity("tmux", panes[n])).toBe(uuid(n));
    expect(spawned).toEqual({ panes: 1, ps: 1 });
  });

  it("looks again when the snapshot's processes name no conversation, and always before a send", async () => {
    const { spawned, state } = fakeTmux();
    // PIDs of this test's own: probes are reused for two seconds by PID.
    state.pids = state.pids.map(id => id + 1_000);
    const panes = objects((await snapshot("tmux")).panes);
    // The agent restarted in its pane after the snapshot.
    state.pids[0] = 99_000_000; await bind(0, uuid(0), 99_000_000);
    expect(await paneIdentity("tmux", panes[0])).toBe(uuid(0));
    expect(spawned).toEqual({ panes: 2, ps: 2 });
    await bind(1, uuid(1), pid(1) + 1_000);
    const target = { server: "tmux", workspace: "s1", tab: "w1", pane: "p1", source: "claude" as const, session: uuid(1) };
    await validateTarget(target);
    const before = spawned.ps;
    await validateTarget(target, true);
    expect(spawned.ps - before).toBe(2);
  });

  it("answers many panes asked about together with a few reads", async () => {
    const { spawned } = fakeTmux();
    const answers = await Promise.all(Array.from({ length: PANES }, (_, n) => tmuxTerminal.processes("tmux", `p${n}`)));
    expect(answers.map(answer => answer.foregroundPids)).toEqual(Array.from({ length: PANES }, (_, n) => [pid(n)]));
    expect(spawned.panes).toBeLessThanOrEqual(2);
    expect(spawned.ps).toBeLessThanOrEqual(3);
  });
});

describe("shared reads", () => {
  it("never answers a caller with a read that started before it asked", async () => {
    let value = "before", reads = 0;
    const gates: (() => void)[] = [];
    const read = sharedReads(async () => { reads++; const seen = value; await new Promise<void>(resolve => gates.push(resolve)); return seen; });
    const first = read("a");
    value = "after";
    const later = [read("a"), read("a")];
    gates.shift()!();
    expect(await first).toBe("before");
    await vi.waitFor(() => expect(gates).toHaveLength(1));
    gates.shift()!();
    expect(await Promise.all(later)).toEqual(["after", "after"]);
    expect(reads).toBe(2);
  });

  it("carries on after a failed read", async () => {
    let fail = true;
    const read = sharedReads(async () => { if (fail) { fail = false; throw new Error("gone"); } return "ok"; });
    const [first, second] = await Promise.allSettled([read("a"), read("a")]);
    expect(first.status).toBe("rejected");
    expect(second).toMatchObject({ status: "fulfilled", value: "ok" });
    expect(await read("a")).toBe("ok");
  });
});

it("keeps every open transcript's index while an overview reads the others", async () => {
  const row = (text: string) => JSON.stringify({ type: "response_item", payload: { type: "message", role: "assistant", content: text } }) + "\n";
  const files = Array.from({ length: PANES }, (_, n) => path.join(root, `${n}.jsonl`));
  for (const file of files) await writeFile(file, row("one"));
  const live = new TranscriptReader(files[0], "codex");
  await live.read();
  const revisions = () => Promise.all(files.map(file => withTranscriptIndex(file, async (_handle, index) => index.revision)));
  const before = await revisions();
  await appendFile(files[0], row("two"));
  expect(await revisions()).toEqual(before);
  // An evicted index would answer this as a replacement backlog.
  expect(await live.read()).toMatchObject({ reset: false, entries: [{ line: 1 }] });
});

describe("fan-out jobs", () => {
  const JOBS = 20;
  async function jobs() {
    const store = path.join(root, "store"), now = new Date().toISOString();
    for (let n = 0; n < JOBS; n++) {
      const directory = path.join(store, ".runtime/agent-fanouts", `job-${n}`);
      await mkdir(directory, { recursive: true });
      await writeFile(path.join(directory, "events.jsonl"), "{}\n");
      await writeFile(path.join(directory, "manifest.json"), JSON.stringify({ schemaVersion: 1, id: `job-${n}`, parent: { provider: "claude", session: uuid(n) },
        provider: "codex", session: uuid(n), taskLabel: `Job ${n}`, cwd: root, worktree: root, eventLog: "events.jsonl", createdAt: now, startedAt: now, updatedAt: now, status: "completed" }));
    }
    return { ...process.env, PHREN_PATH: store };
  }
  const manifests = (list: string[]) => list.filter(file => file.endsWith("manifest.json")).length;

  it("lists the jobs once or twice for all conversations asked about together", async () => {
    const env = await jobs();
    opened.lstat.length = 0;
    const trees = await Promise.all(Array.from({ length: JOBS }, (_, n) => fanoutChildren("claude", uuid(n), env)));
    expect(trees.map(tree => tree.map(child => child.path))).toEqual(Array.from({ length: JOBS }, (_, n) => [`Job ${n}`]));
    expect(manifests(opened.lstat)).toBeLessThanOrEqual(JOBS * 2);
  });

  it("reads no manifest on the message tick until a message is queued", async () => {
    const env = await jobs();
    const run = vi.fn(async () => 0);
    const service = new FanoutMessages(env, { validate: async () => ({}), tree: async () => [], run });
    opened.readFile.length = 0;
    await service.tick();
    expect(manifests(opened.readFile)).toBe(0);
    const messages = path.join(env.PHREN_PATH, ".runtime/agent-fanouts/job-3/messages");
    await mkdir(messages);
    await writeFile(path.join(messages, `2026-01-01T00-00-00-000Z-${uuid(1)}.queued.json`),
      JSON.stringify({ id: uuid(1), text: "Continue", status: "queued", createdAt: new Date().toISOString() }));
    await service.tick();
    expect(run).toHaveBeenCalledTimes(1);
  });
});
