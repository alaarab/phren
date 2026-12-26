import { appendFile, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BridgeError } from "./protocol.js";
import type { ChangeLookup } from "./changes.js";
import { type Entry, TranscriptReader } from "./transcripts.js";

/** The conductor's rows between 16:55 and 17:10 PDT on 2026-09-29, one kind
 * per raw line in the order its transcript wrote them, text redacted: short
 * `[voice]` turns and dispatch returns, Bash and MCP calls, and the hidden
 * rows Claude Code writes between them. */
const WINDOW = ("think reply hidden hidden voice hidden hidden call result hidden think call result hidden think call hidden hidden hidden hidden hidden mode hidden hidden result hidden think call result hidden call result hidden hidden think reply hidden hidden hidden prompt hidden hook hidden hidden hidden hidden hidden mode hidden hidden call call result result hidden think reply hidden hidden voice hidden hidden think call result hidden think call result hidden hidden hidden hidden hidden hidden mode hidden hidden call result hidden reply hidden hidden voice hidden hidden think reply hidden hidden voice hidden hidden think reply hidden hidden prompt hidden hook hidden queued call result consumed input").split(" ");
/** An earlier exchange, as the same session writes one. */
const EARLIER = "voice hidden hook think call result hidden think reply hidden".split(" ");

type Kind = typeof WINDOW[number];
let calls = 0;
function row(kind: Kind, at: number): string {
  const timestamp = new Date(Date.UTC(2026, 8, 29, 23, 0) + at * 1_000).toISOString(), uuid = `u${at}`;
  const assistant = (content: unknown[]) => ({ type: "assistant", uuid, timestamp, message: { role: "assistant", content } });
  switch (kind) {
    case "voice": return JSON.stringify({ type: "user", uuid, timestamp, permissionMode: "auto", message: { role: "user", content: `[voice] redacted ${at}` } });
    case "prompt": return JSON.stringify({ type: "user", uuid, timestamp, permissionMode: "auto", message: { role: "user", content: `Return: redacted ${at}` } });
    case "queued": return JSON.stringify({ type: "queue-operation", operation: "enqueue", timestamp, content: `[voice] redacted ${at}` });
    case "consumed": return JSON.stringify({ type: "queue-operation", operation: "remove", timestamp, content: `[voice] redacted ${at - 3}` });
    case "input": return JSON.stringify({ type: "attachment", uuid, timestamp, attachment: { type: "queued_command", prompt: "redacted", commandMode: "prompt" } });
    case "hook": return JSON.stringify({ type: "attachment", uuid, timestamp, attachment: { type: "hook_success", hookEvent: "UserPromptSubmit", content: "◆ phren · redacted" } });
    case "mode": return JSON.stringify({ type: "permission-mode", permissionMode: "auto", timestamp });
    case "think": return JSON.stringify(assistant([{ type: "thinking", thinking: "", signature: "redacted" }]));
    case "reply": return JSON.stringify(assistant([{ type: "text", text: `redacted reply ${at}` }]));
    case "call": return JSON.stringify(assistant([{ type: "tool_use", id: `toolu_${++calls}`, name: "Bash", input: { command: "redacted" } }]));
    case "result": return JSON.stringify({ type: "user", uuid, timestamp, message: { role: "user", content: [{ type: "tool_result", tool_use_id: `toolu_${calls}`, content: "redacted" }] } });
    default: return JSON.stringify({ type: "attachment", uuid, timestamp, attachment: { type: "deferred_tools_delta" } });
  }
}

type Page = { entries: Entry[]; totalLines: number; reset: boolean };
/** What the phone keeps (AgentChatHistory.receive): a frame that says
 * reset with any lines replaces the chat; the resume cursor is the largest
 * `totalLines` seen, minus one. */
class Phone {
  rows = new Map<string, Entry>();
  totalLines = 0;
  receive(page: Page) {
    if (page.reset && (page.totalLines > 0 || page.entries.length)) this.rows.clear();
    for (const entry of page.entries) this.rows.set(`${entry.line}:${JSON.stringify(entry.raw)}`, entry);
    this.totalLines = Math.max(this.totalLines, page.totalLines);
  }
  get afterLine() { return this.totalLines - 1; }
  lines() { return new Set([...this.rows.values()].map(entry => entry.line)); }
}

describe("a phone resuming the conductor's chat", () => {
  let root: string, file: string;
  beforeEach(async () => {
    calls = 0;
    root = await mkdtemp(path.join(tmpdir(), "phren-resume-"));
    file = path.join(root, "t.jsonl");
    vi.stubEnv("PHREN_BRIDGE_HOME", path.join(root, "bridge"));
  });
  afterEach(async () => { vi.unstubAllEnvs(); await rm(root, { recursive: true, force: true }); });

  async function visibleLines(): Promise<number[]> {
    const lines: number[] = [];
    let before: number | undefined;
    for (;;) {
      const page = await new TranscriptReader(file, "claude").read(before);
      lines.push(...page.entries.map(entry => entry.line));
      if (!page.hasMore) return [...new Set(lines)].sort((a, b) => a - b);
      before = page.startLine;
    }
  }

  it.each([100, 101])("replaces the retained chat after an offline rewrite to %i lines", async count => {
    const history = (length: number, start: number) =>
      Array.from({ length }, (_, at) => row("reply", start + at)).join("\n") + "\n";
    await writeFile(file, history(100, 0));
    const first = await new TranscriptReader(file, "claude").read();
    expect(first.revision).toEqual(expect.any(String));
    await writeFile(file + ".new", history(count, 500));
    await rename(file + ".new", file);
    for (const revision of [null, first.revision]) {
      const phone = new Phone();
      phone.receive(first);
      const page = await new TranscriptReader(file, "claude").readAfter(phone.afterLine, undefined, revision);
      expect(page.reset).toBe(true);
      expect(page.revision).not.toBe(first.revision);
      phone.receive(page);
      expect([...phone.rows.values()]).toEqual((await new TranscriptReader(file, "claude").read()).entries);
      expect(JSON.stringify([...phone.rows.values()])).toContain("redacted reply 599");
      expect(JSON.stringify([...phone.rows.values()])).not.toContain("redacted reply 99");
    }
  });

  it.each([true, false])("checks the old phone's cursor across restart and another opening (rewrite %s)", async rewrite => {
    const history = (start: number, count: number) =>
      Array.from({ length: count }, (_, i) => row("reply", start + i)).join("\n") + "\n";
    await writeFile(file, history(0, 100));
    const phone = new Phone();
    phone.receive(await new TranscriptReader(file, "claude").read());
    if (rewrite) {
      await writeFile(file + ".new", history(500, 101));
      await rename(file + ".new", file);
    } else await appendFile(file, history(100, 1));
    try {
      vi.resetModules();
      const { TranscriptReader: Restarted } = await import("./transcripts.js");
      const other = await new Restarted(file, "claude").read();
      const resumed = await new Restarted(file, "claude").readAfter(phone.afterLine, undefined, null);
      expect(resumed.reset).toBe(rewrite);
      phone.receive(resumed);
      if (rewrite) expect([...phone.rows.values()]).toEqual(other.entries);
      else expect(resumed.entries.map(entry => entry.line)).toEqual([100]);
      vi.resetModules();
      const { TranscriptReader: Again } = await import("./transcripts.js");
      expect((await new Again(file, "claude").readAfter(99, undefined, null)).reset).toBe(rewrite);
    } finally { vi.resetModules(); }
  });

  it("resumes an unchanged legacy cursor immediately after a restart", async () => {
    await writeFile(file, row("reply", 0) + "\n");
    await new TranscriptReader(file, "claude").read();
    await appendFile(file, row("reply", 1) + "\n");
    try {
      vi.resetModules();
      const { TranscriptReader: Restarted } = await import("./transcripts.js");
      expect(await new Restarted(file, "claude").readAfter(0, undefined, null)).toMatchObject({ reset: false, startLine: 1 });
    } finally { vi.resetModules(); }
  });

  it("replaces retained rows on the first nonempty page after truncation", async () => {
    await writeFile(file, row("reply", 1) + "\n" + row("reply", 2) + "\n");
    const phone = new Phone(), live = new TranscriptReader(file, "claude");
    phone.receive(await live.read());
    await writeFile(file, "");
    const empty = await live.read();
    expect(empty).toMatchObject({ reset: true, totalLines: 0 });
    phone.receive(empty);
    expect((await live.read()).reset).toBe(false);
    await appendFile(file, row("reply", 3) + "\n");
    const replacement = await live.read();
    expect(replacement).toMatchObject({ reset: true, totalLines: 1 });
    phone.receive(replacement);
    expect([...phone.rows.values()]).toEqual(replacement.entries);
    await appendFile(file, row("reply", 4) + "\n");
    expect(await live.read()).toMatchObject({ reset: false, startLine: 1 });
  });

  it("does not let a different reader certify an earlier cursor with no saved boundary", async () => {
    await writeFile(file, row("reply", 10) + "\n" + row("reply", 11) + "\n");
    await new TranscriptReader(file, "claude").read();
    expect(await new TranscriptReader(file, "claude").readAfter(0, undefined, null)).toMatchObject({ reset: true, startLine: 0 });
    expect(await new TranscriptReader(file, "claude").readAfter(1, undefined, null)).toMatchObject({ reset: false, startLine: 2 });
  });

  it("replaces an unverifiable line-only socket cursor after a cold start", async () => {
    await writeFile(file, row("reply", 10) + "\n" + row("reply", 11) + "\n");
    const first = await new TranscriptReader(file, "claude").readAfter(0, undefined, null);
    expect(first).toMatchObject({ reset: true, startLine: 0, totalLines: 2 });
    await appendFile(file, row("reply", 12) + "\n");
    const next = await new TranscriptReader(file, "claude").readAfter(1, undefined, null);
    expect(next).toMatchObject({ reset: false, startLine: 2, totalLines: 3 });
  });

  it("merges only a matching revision after a normal append", async () => {
    await writeFile(file, row("reply", 0) + "\n");
    const first = await new TranscriptReader(file, "claude").read();
    await appendFile(file, row("reply", 1) + "\n");
    const resume = (revision: string | null) => new TranscriptReader(file, "claude").readAfter(0, undefined, revision);
    expect(await resume(null)).toMatchObject({ reset: false, revision: first.revision, startLine: 1 });
    expect(await resume(first.revision!)).toMatchObject({ reset: false, revision: first.revision, startLine: 1 });
    expect(await resume("previous-hook")).toMatchObject({ reset: true, startLine: 0 });
  });

  it("keeps its recent turns when it scrolls up, and a reconnect after that skips nothing", async () => {
    const earlier = Array.from({ length: 12 }, () => EARLIER).flat();
    await writeFile(file, [...earlier, ...WINDOW].map((kind, at) => row(kind, at)).join("\n") + "\n");
    const phone = new Phone();
    // The chat opens: the Hook's first page is its newest 60 entries.
    const live = new TranscriptReader(file, "claude");
    const opening = await live.read();
    phone.receive(opening);
    const recent = [...phone.lines()];
    expect(recent.length).toBeGreaterThan(0);
    // Scrolling up fetches /v1/transcripts/history, which reads with a fresh reader.
    const older = await new TranscriptReader(file, "claude").read(Math.min(...recent));
    expect(older.entries.length).toBeGreaterThan(0);
    expect(older.reset).toBe(false);
    phone.receive(older);
    for (const line of recent) expect(phone.lines().has(line)).toBe(true);
    // More turns land while the socket is down; the phone reconnects from its cursor.
    const more = ["voice", "hidden", "think", "reply"];
    await appendFile(file, more.map((kind, at) => row(kind, earlier.length + WINDOW.length + at)).join("\n") + "\n");
    phone.receive(await new TranscriptReader(file, "claude").readAfter(phone.afterLine, undefined, null));
    // Everything from the older page to the newest reply is in the chat.
    const expected = (await visibleLines()).filter(line => line >= Math.min(...phone.lines()));
    expect([...phone.lines()].sort((a, b) => a - b)).toEqual(expected);
  });

  it("resumes at a row it held for a pending diff instead of past it", async () => {
    await writeFile(file, WINDOW.slice(0, 5).map((kind, at) => row(kind, at)).join("\n") + "\n");
    let pending = true;
    const changes: ChangeLookup = { pending: () => pending, changes: async () => undefined };
    const live = new TranscriptReader(file, "claude", undefined, changes);
    const phone = new Phone();
    phone.receive(await live.read());
    // A Bash call, its output (whose diff is still being taken) and the reply after it.
    const start = WINDOW.slice(0, 5).length;
    const turn = ["think", "call", "result", "hidden", "reply"];
    await appendFile(file, turn.map((kind, at) => row(kind, start + at)).join("\n") + "\n");
    const page = await live.read();
    expect(page.entries.map(entry => entry.line)).toEqual([start, start + 1]);
    expect(page.totalLines).toBe(start + 2);
    phone.receive(page);
    // The socket drops before the next poll; PostToolUse has run meanwhile.
    pending = false;
    phone.receive(await new TranscriptReader(file, "claude", undefined, changes).readAfter(phone.afterLine, undefined, null));
    expect(phone.lines()).toEqual(new Set(await visibleLines()));
  });

  /** A Bash call and its output of `size` characters, as two transcript lines. */
  function callWithOutput(at: number, size: number): string[] {
    const id = `toolu_big_${at}`, timestamp = new Date(Date.UTC(2026, 8, 29, 23, 0) + at * 1_000).toISOString();
    return [
      JSON.stringify({ type: "assistant", uuid: `u${at}`, timestamp, message: { role: "assistant", content: [{ type: "tool_use", id, name: "Bash", input: { command: "redacted" } }] } }),
      JSON.stringify({ type: "user", uuid: `u${at + 1}`, timestamp, message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: `START${"x".repeat(size)}END` }] } }),
    ];
  }
  /** The frame the Hook sends for a page, in bytes. */
  const frameBytes = (page: object) => Buffer.byteLength(JSON.stringify({ ...page, type: "backlog", source: "claude", session: "00000000-0000-4000-8000-000000000000" }));
  const FRAME_LIMIT = 262_144;

  it("sends a reconnect delta larger than a page whole and in order, in frames under 256 KB", async () => {
    const start = WINDOW.slice(0, 5);
    await writeFile(file, start.map((kind, at) => row(kind, at)).join("\n") + "\n");
    const phone = new Phone();
    phone.receive(await new TranscriptReader(file, "claude").read());
    // Six tool outputs of 100 KB land while the socket is down.
    const outputs = Array.from({ length: 6 }, (_, turn) => start.length + turn * 2 + 1);
    await appendFile(file, outputs.flatMap(line => callWithOutput(line - 1, 100_000)).join("\n") + "\n");
    const total = start.length + outputs.length * 2;

    let reader = new TranscriptReader(file, "claude");
    const frames = [await reader.readAfter(phone.afterLine, undefined, null)];
    phone.receive(frames[0]);
    expect(frames[0].entries[0].line).toBe(start.length);
    expect(phone.totalLines).toBeLessThan(total);
    // The socket drops after the first page; the phone reconnects from its cursor.
    reader = new TranscriptReader(file, "claude");
    frames.push(await reader.readAfter(phone.afterLine, undefined, null));
    phone.receive(frames[1]);
    // Each later poll of the same stream sends the next page.
    while (phone.totalLines < total) { frames.push(await reader.read()); phone.receive(frames.at(-1)!); }

    for (const frame of frames) { expect(frameBytes(frame)).toBeLessThan(FRAME_LIMIT); expect(frame.reset).toBe(false); }
    const received = frames.flatMap(frame => frame.entries.map(entry => entry.line));
    expect(received).toEqual([...received].sort((a, b) => a - b));
    for (const line of outputs) expect(phone.lines().has(line)).toBe(true);
  });

  it("replaces a delta too large to page with its newest page, and scrolling up reaches the rest", async () => {
    const start = WINDOW.slice(0, 5);
    await writeFile(file, start.map((kind, at) => row(kind, at)).join("\n") + "\n");
    const phone = new Phone();
    phone.receive(await new TranscriptReader(file, "claude").read());
    // Thirty tool outputs of 100 KB, 3 MB in all, land while the socket is down.
    const outputs = Array.from({ length: 30 }, (_, turn) => start.length + turn * 2 + 1);
    await appendFile(file, outputs.flatMap(line => callWithOutput(line - 1, 100_000)).join("\n") + "\n");

    const newest = await new TranscriptReader(file, "claude").readAfter(phone.afterLine, undefined, null);
    expect(frameBytes(newest)).toBeLessThan(FRAME_LIMIT);
    // It stops short of the phone's cursor, so it says it replaces the chat.
    expect(newest.startLine).toBeGreaterThan(start.length);
    expect(newest.reset).toBe(true);
    phone.receive(newest);
    expect(phone.lines().has(outputs.at(-1)!)).toBe(true);
    for (let before = newest.startLine; before > 0;) {
      const older = await new TranscriptReader(file, "claude").read(before);
      expect(frameBytes(older)).toBeLessThan(FRAME_LIMIT);
      expect(older.startLine).toBeLessThan(before);
      phone.receive(older);
      before = older.startLine;
    }
    for (const line of outputs) expect(phone.lines().has(line)).toBe(true);
  });

  it("shows the start and end of a tool output of several megabytes instead of leaving it out", async () => {
    await writeFile(file, [row("voice", 0), ...callWithOutput(1, 3_000_000)].join("\n") + "\n");
    const page = await new TranscriptReader(file, "claude").read();
    expect(frameBytes(page)).toBeLessThan(FRAME_LIMIT);
    const output = JSON.stringify(page.entries.find(entry => entry.line === 2)?.raw);
    expect(output).toContain("STARTxxx");
    expect(output).toContain("xxxEND");
    expect(output).toContain("characters left out");
  });

  it("keeps tool output visible when change capture fails and reports its error", async () => {
    await writeFile(file, ["call", "result", "reply"].map((kind, at) => row(kind, at)).join("\n") + "\n");
    const changes: ChangeLookup = { pending: () => false,
      changes: async () => { throw new BridgeError(503, "Git failed.", { code: "git-capture-failed" }); } };
    const page = await new TranscriptReader(file, "claude", undefined, changes).read();
    expect(page.entries.map(entry => entry.line)).toEqual([0, 1, 2]);
    expect(page.entries[1].raw).toMatchObject({ phren_change_errors: {
      toolu_1: { error: "Git failed.", code: "git-capture-failed" },
    } });
  });

});
