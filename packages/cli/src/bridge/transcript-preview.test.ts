import { afterEach, describe, expect, it, vi } from "vitest";
import { appendFile, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { logger } from "../logger.js";
import { claudeBoldMarkdown, claudeChrome, claudePanePreview, CodexRolloutPreview, readDeltaPreview, readPreviewPane, TranscriptPreviewStream, unwrapTerminalLines } from "./transcript-preview.js";
import { TranscriptReader, transcriptPath } from "./transcripts.js";
import type { Target } from "./protocol.js";

const target: Target = { source: "claude", session: "preview-session", server: "default", workspace: "w1", tab: "w1:t1", pane: "w1:p1" };
const start = "2026-09-22T10:00:00.000Z";
const user = { line: 0, raw: { type: "user", timestamp: start, message: { content: "Explain this" } } };
const roots: string[] = [];
async function scratch() {
  const base = path.resolve(".scratch"); await mkdir(base, { recursive: true });
  const root = await mkdtemp(path.join(base, "preview-")); roots.push(root); return root;
}
afterEach(async () => { vi.useRealTimers(); vi.unstubAllEnvs(); await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });

// Reconstructed from the owner's 2026-11-07 screens. Claude 2.1.319's diff
// sidebar uses bold filenames and dim/italic untracked-file instructions.
const sidebarScreen = (left: string[], right: string[]) => [
  "❯ Explain this",
  ...left.map((line, index) => line.padEnd(112) + (right[index] ?? "")),
  "✻ Working… (8s · esc to interrupt)", "❯",
].join("\n");
const fileSidebar = sidebarScreen([
  "⏺ I've started a fresh CI run (pipeline 2) on the iOS repo's setup branch, so it picks up your token.",
  "  It runs on the Mac runners. The MacBook was very busy earlier, so it may queue for a while.",
  "  I'll report when it passes or fails.", "",
  "  The build 1 TestFlight upload is still being watched too.",
], [
  "\x1b[1m.claude/skills/audit\x1b[22m",
  "\x1b[1m.claude/skills/codex-iterate\x1b[22m",
  "\x1b[1m.claude/skills/conductor\x1b[22m",
  "\x1b[1m.claude/skills/creative\x1b[22m",
  "\x1b[1m.claude/skills/dev-loop\x1b[22m",
]);
const grantText = "I can't mint credentials for myself, and my current example.dev token lacks the write scopes needed for tokens or CI variables. I'm starting a setup grant now, which you approve once from your phone.";
const grantSidebar = sidebarScreen([
  "⏺ I can't mint credentials for myself, and my current example.dev token lacks the write",
  "  scopes needed for tokens or CI variables. I'm starting a setup grant now, which you",
  "  approve once from your phone.",
], [
  "\x1b[2;3mNew file not yet staged.\x1b[23;22m",
  "\x1b[2;3mRun `git add :/.claude/skill-manifest.json` to see line counts.\x1b[23;22m",
  "\x1b[1m.claude/skills/audit\x1b[22m (untracked)",
]);

describe("live reply previews", () => {
  it.each([
    [fileSidebar, "I've started a fresh CI run (pipeline 2) on the iOS repo's setup branch, so it picks up your token. It runs on the Mac runners. The MacBook was very busy earlier, so it may queue for a while. I'll report when it passes or fails. The build 1 TestFlight upload is still being watched too."],
    [grantSidebar, grantText],
  ])("separates a diff sidebar from the reply before unwrapping", (screen, expected) => {
    expect(claudePanePreview(screen, "Explain this").replace(/\s+/g, " ")).toBe(expected);
  });

  it("crops touching text and unstyled panel wraps at the established column", () => {
    const screen = sidebarScreen([
      "⏺ " + "The reply fills this row. ".repeat(4) + "Still!",
      "  The next reply row.", "", "  The reply ends here.",
    ], [
      "\x1b[1m.claude/skills/audit\x1b[22m",
      "\x1b[1m.claude/skills/codex-iterate\x1b[22m",
      "laude/skills/conductor",
      "\x1b[1m.claude/skills/creative\x1b[22m",
    ]);
    expect(claudePanePreview(screen, "Explain this")).toBe(
      "The reply fills this row. ".repeat(4) + "Still! The next reply row.\n\nThe reply ends here.");
  });

  // Owner's 2026-11-17 screen: a 108-column pane with no panel. Aligned, styled
  // tool output was taken for one, and every row was cut at about 22 columns.
  it("does not take aligned styled output in the reply region for a diff sidebar", () => {
    const reply = "The duel runner now reports per-ability usage, with every ability working, though the ranger out-damages the brute on these placeholder numbers.";
    const screen = [
      "❯ Explain this",
      "⏺ Bash(dotnet test)",
      "  ⎿  Passed            \x1b[1mSimTests\x1b[22m",
      "     Passed            \x1b[1mDuelTests\x1b[22m",
      "     \x1b[32mranger\x1b[39m" + " ".repeat(40) + "\x1b[32m40 wins\x1b[39m",
      "     \x1b[31mbrute\x1b[39m" + " ".repeat(41) + "\x1b[31m0 wins\x1b[39m",
      "",
      "⏺ The duel runner now reports per-ability usage, with every ability working, though the ranger out-damages",
      "  the brute on these placeholder numbers.",
      "✻ Working… (8s · esc to interrupt)", "❯",
    ].join("\n");
    expect(claudePanePreview(screen, "Explain this")).toBe(reply);
  });

  it("withholds a read whose panel has no safe boundary", () => {
    const ambiguous = [
      "❯ Explain this", "⏺ The reply is still being written.",
      "                                                \x1b[2;3mNew file not yet staged.\x1b[0m", "❯",
    ].join("\n");
    expect(claudePanePreview(ambiguous, "Explain this")).toBe("");
    expect(claudePanePreview(ambiguous.replace(/\x1b\[[0-9;]*m/g, ""), "Explain this")).toBe("");
    expect(claudePanePreview(fileSidebar.replace("I've", "我"), "Explain this")).toBe("");
  });

  it.each([grantSidebar, "❯ Explain this\n⏺ " + grantText + "\n❯"])("does not preview a landed paragraph beside the diff sidebar or scrolled off its opening", async initial => {
    let screen = initial;
    const stream = new TranscriptPreviewStream(target, async () => screen);
    stream.observe([user]);
    expect((await stream.update("working", undefined, 0))?.preview?.text).toBeTruthy();
    stream.observe([{ line: 1, raw: { type: "assistant", timestamp: start,
      message: { content: [{ type: "text", text: "The existing token can read repository metadata and pipeline status, but changing setup requires a separate grant. I checked the available scopes and confirmed that this account must approve the device login before I can configure the runner or create CI variables.\n\n" + grantText + "\n\nI will wait for approval." }] } } }]);
    expect(await stream.update("working", undefined, 100)).toEqual({ preview: null });
    expect((await stream.update("working", undefined, 500))?.preview ?? null).toBeNull();
    screen = "⏺ " + grantText + "\n✻ Working… (8s · esc to interrupt)\n❯";
    expect((await stream.update("working", undefined, 1000))?.preview ?? null).toBeNull();
    screen = "❯ Explain this\n⏺ Your setup grant is now ready.\n❯";
    expect((await stream.update("working", undefined, 1500))?.preview?.text).toBe("Your setup grant is now ready.");
  });

  it("returns no pane text when Herdr fails, logging the reason once per pane", async () => {
    vi.stubEnv("PHREN_HERDR_HOME", await scratch());
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    try {
      const failing = { ...target, pane: "w1:p-missing" };
      expect(await readPreviewPane(failing)).toBe("");
      expect(await readPreviewPane(failing)).toBe("");
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0][1]).toBe("Preview pane read for default/w1:p-missing failed: Herdr is not reachable on this computer (ENOENT: Herdr is not running).");
    } finally { warn.mockRestore(); }
  });

  it("bounds OpenCode sidecar bytes while accepting the full escaped text limit", async () => {
    const file = path.join(await scratch(), "opencode.events.jsonl");
    const source = { ...target, source: "opencode" as const };
    const preview = { turnStartedAt: start, text: "\u0000".repeat(32_768) };
    await writeFile(file + ".preview.json", JSON.stringify(preview));
    expect(await readDeltaPreview(source, file)).toEqual(preview);
    await writeFile(file + ".preview.json", JSON.stringify({ turnStartedAt: start, text: "Small text" }) + " ".repeat(1_000_000));
    expect(await readDeltaPreview(source, file)).toBeNull();
  });

  // O_NOFOLLOW does not exist on Windows, and the Hook supports macOS and Linux only.
  it.skipIf(process.platform === "win32")("does not follow an OpenCode preview sidecar symlink", async () => {
    const root = await scratch(), file = path.join(root, "opencode.events.jsonl");
    const other = path.join(root, "other.json");
    await writeFile(other, JSON.stringify({ turnStartedAt: start, text: "Other file" }));
    await symlink(other, file + ".preview.json");
    expect(await readDeltaPreview({ ...target, source: "opencode" }, file)).toBeNull();
  });

  it("streams growing Claude pane text at most twice a second, and stops at the real entry", async () => {
    let words = "The first";
    const pane = vi.fn(async () => `╭────╮\n❯ Explain this\n⏺ ${words}\n✻ Working… (esc to interrupt)\n❯ composer\n╰────╯`);
    const stream = new TranscriptPreviewStream(target, pane);
    stream.observe([user]);
    expect(await stream.update("working", undefined, 0)).toEqual({ preview: { turnStartedAt: start, text: "The first" } });
    expect(stream.verb).toBe("Working");
    words = "The first words grow";
    expect(await stream.update("working", undefined, 100)).toBeUndefined();
    expect(pane).toHaveBeenCalledTimes(1);
    expect(await stream.update("working", undefined, 500)).toEqual({ preview: { turnStartedAt: start, text: words } });
    expect(await stream.update("working", undefined, 1000)).toBeUndefined();
    stream.observe([{ line: 1, raw: { type: "assistant", timestamp: "2026-09-22T10:00:01Z", message: { content: words, stop_reason: "tool_use" } } }]);
    // The text stops at the real entry; Claude's spinner verb carries on.
    expect(await stream.update("working", undefined, 1600)).toEqual({ preview: null });
    expect(stream.verb).toBe("Working");
    await stream.update("idle", undefined, 2600, { ended: true });
    expect(stream.verb).toBeUndefined();
  });

  it("previews the reply written after a tool and after thinking, never one that already landed", async () => {
    let screen = "❯ Explain this\n⏺ Let me check the parser first.\n✻ Working… (3s · esc to interrupt)\n❯";
    const stream = new TranscriptPreviewStream(target, async () => screen);
    const row = (line: number, raw: Record<string, unknown>) => ({ line, raw: { timestamp: "2026-09-22T10:00:01Z", ...raw } });
    stream.observe([user]);
    expect(await stream.update("working", undefined, 0)).toEqual({ preview: { turnStartedAt: start, text: "Let me check the parser first." } });
    // The text lands, then the tool call and its result.
    stream.observe([
      row(1, { type: "assistant", message: { content: [{ type: "text", text: "Let me check the parser first." }] } }),
      row(2, { type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "ls src" } }], stop_reason: "tool_use" } }),
      row(3, { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "parser.ts" }] } }),
    ]);
    screen = "❯ Explain this\n⏺ Let me check the parser first.\n⏺ Bash(ls src)\n  ⎿  parser.ts\n✻ Working… (6s · esc to interrupt)\n❯";
    expect(await stream.update("working", undefined, 600)).toEqual({ preview: null });
    // The answer written after the tool previews as it grows, still at most twice a second.
    screen = "❯ Explain this\n⏺ Let me check the parser first.\n⏺ Bash(ls src)\n  ⎿  parser.ts\n⏺ The parser is\n❯";
    expect(await stream.update("working", undefined, 1200)).toEqual({ preview: { turnStartedAt: start, text: "The parser is" } });
    screen = screen.replace("The parser is", "The parser is fine: one file");
    expect(await stream.update("working", undefined, 1400)).toBeUndefined();
    expect(await stream.update("working", undefined, 1800)).toEqual({ preview: { turnStartedAt: start, text: "The parser is fine: one file" } });
    // A long turn scrolls its prompt off the screen; tool output at the top is never a reply.
    stream.observe([row(4, { type: "assistant", message: { content: [{ type: "text", text: "The parser is fine: one file" }] } }),
      row(5, { type: "assistant", message: { content: [{ type: "thinking", thinking: "private" }] } })]);
    screen = "     parser.ts\n     lexer.ts\n⏺ Bash(wc -l src/*)\n  ⎿  40 total\n✻ Thinking… (9s · esc to interrupt)\n❯";
    expect(await stream.update("working", undefined, 2400)).toEqual({ preview: null });
    screen = "  ⎿  40 total\n⏺ So the whole parser is 40 lines.\n❯";
    expect(await stream.update("working", undefined, 3000)).toEqual({ preview: { turnStartedAt: start, text: "So the whole parser is 40 lines." } });
    // The final entry clears it.
    stream.observe([row(6, { type: "assistant", message: { content: [{ type: "text", text: "So the whole parser is 40 lines." }], stop_reason: "end_turn" } })]);
    expect(await stream.update("working", undefined, 3600)).toEqual({ preview: null });
  });

  it("never previews an older turn's reply when this turn's prompt is drawn otherwise than written", async () => {
    // A slash command's entry holds its command tags; the pane shows "❯ /code-review".
    let screen = "⏺ Yes, the parser handles that.\n❯ /code-review\n⏺ Skill(code-review)\n  ⎿  Loaded\n✻ Working… (4s · esc to interrupt)\n❯";
    const stream = new TranscriptPreviewStream(target, async () => screen);
    stream.observe([{ line: 0, raw: { type: "user", timestamp: start, message: { content: "<command-message>code-review is running…</command-message>\n<command-name>/code-review</command-name>" } } },
      { line: 1, raw: { type: "assistant", timestamp: start, message: { content: [{ type: "tool_use", id: "s1", name: "Skill", input: {} }] } } }]);
    // A frame for the spinner, with no reply text.
    expect(await stream.update("working", undefined, 0)).toEqual({ preview: null });
    screen = screen.replace("✻ Working…", "⏺ No findings in this diff.\n✻ Working…");
    expect(await stream.update("working", undefined, 600)).toEqual({ preview: { turnStartedAt: start, text: "No findings in this diff." } });
    // Thinking before this turn draws any block: the older turn's prompt has one under it, this one only the spinner.
    const thinking = new TranscriptPreviewStream(target, async () => "❯ fix the tests\n⏺ All 12 tests pass now.\n❯ /code-review\n∴ Thinking…\n✻ Cogitating… (2s · esc to interrupt)\n❯");
    thinking.observe([{ line: 0, raw: { type: "user", timestamp: start, message: { content: "<command-name>/code-review</command-name>" } } },
      { line: 1, raw: { type: "assistant", timestamp: start, message: { content: [{ type: "thinking", thinking: "private" }] } } }]);
    expect((await thinking.update("working", undefined, 0))?.preview ?? null).toBeNull();
  });

  it("previews a new block that starts with a short landed one's words", async () => {
    const stream = new TranscriptPreviewStream(target, async () => "❯ Explain this\n⏺ Let me check.\n⏺ Bash(ls)\n  ⎿  a\n⏺ Let me check the failing tests next.\n❯");
    stream.observe([user, { line: 1, raw: { type: "assistant", timestamp: start, message: { content: [{ type: "text", text: "Let me check." }] } } }]);
    expect(await stream.update("working", undefined, 0)).toEqual({ preview: { turnStartedAt: start, text: "Let me check the failing tests next." } });
  });

  it("previews a new block that shares a long landed one's opening once its words part from it", async () => {
    const landed = "The configuration for the production deployment is currently invalid.";
    let block = "The configuration for the production deployment is";
    const stream = new TranscriptPreviewStream(target, async () => `❯ Explain this\n⏺ ${landed}\n⏺ Bash(fix)\n  ⎿  ok\n⏺ ${block}\n❯`);
    stream.observe([user, { line: 1, raw: { type: "assistant", timestamp: start, message: { content: [{ type: "text", text: landed }] } } }]);
    // Still a prefix of the landed block: it may be that block drawn again.
    expect((await stream.update("working", undefined, 0))?.preview ?? null).toBeNull();
    block = "The configuration for the production deployment is now valid.";
    expect(await stream.update("working", undefined, 600)).toEqual({ preview: { turnStartedAt: start, text: block } });
    // A short new ending still parts from the landed one, though the landed one ends with its words.
    block = "The configuration for the production deployment is valid.";
    expect(await stream.update("working", undefined, 1200)).toBeUndefined();
  });

  it("knows a landed block again though the pane leaves out a row it takes for chrome and a wrapped number", async () => {
    const landed = "The hook is registered but never fires on this machine.\n\nTip: run it with PHREN_DEBUG=1 to see why.\n\n"
      + "After that, the lockfile pins version 3. Then restart the session and try the command again.";
    const screen = "❯ Explain this\n⏺ The hook is registered but never fires on this machine.\n\n  Tip: run it with PHREN_DEBUG=1 to see why.\n\n"
      + "  After that, the lockfile pins version\n  3. Then restart the session and try the command again.\n⏺ Bash(npm test)\n  ⎿  ok\n✻ Working… (8s · esc to interrupt)\n❯";
    const stream = new TranscriptPreviewStream(target, async () => screen);
    stream.observe([user, { line: 1, raw: { type: "assistant", timestamp: start, message: { content: [{ type: "text", text: landed }] } } }]);
    expect((await stream.update("working", undefined, 0))?.preview ?? null).toBeNull();
  });

  it("knows a landed block again though the pane draws its code fence, list and link otherwise", async () => {
    const landed = "Run:\n```bash\nnpm test\n```\n1. then [the docs](https://example.com/docs)\n1. and the lint";
    const screen = "❯ Explain this\n⏺ Run:\n\n  npm test\n\n  1. then the docs\n  2. and the lint\n⏺ Bash(npm test)\n  ⎿  ok\n✻ Working… (8s · esc to interrupt)\n❯";
    const stream = new TranscriptPreviewStream(target, async () => screen);
    stream.observe([user, { line: 1, raw: { type: "assistant", timestamp: start, message: { content: [{ type: "text", text: landed }] } } }]);
    // A frame for the spinner, with no reply text.
    expect(await stream.update("working", undefined, 0)).toEqual({ preview: null });
  });

  it("stops reading the pane when the transcript ends the turn, though the snapshot still says working", async () => {
    const pane = vi.fn(async () => "❯ Explain this\n⏺ Partial reply\n✻ Working… (esc to interrupt)\n❯");
    for (const end of [
      { type: "assistant", timestamp: "2026-09-22T10:00:02Z", message: { content: [{ type: "text", text: "Done." }], stop_reason: "end_turn" } },
      { type: "system", subtype: "turn_duration", durationMs: 2000, timestamp: "2026-09-22T10:00:02Z" },
    ]) {
      pane.mockClear();
      const stream = new TranscriptPreviewStream(target, pane);
      stream.observe([user]);
      expect(await stream.update("working", undefined, 0)).toEqual({ preview: { turnStartedAt: start, text: "Partial reply" } });
      stream.observe([{ line: 1, raw: end }]);
      expect(stream.verb).toBeUndefined();
      // A stale shared snapshot keeps reporting "working" for up to 2.5 s.
      expect(await stream.update("working", undefined, 600)).toEqual({ preview: null });
      for (const at of [1200, 1800, 2400]) expect(await stream.update("working", undefined, at)).toBeUndefined();
      expect(pane).toHaveBeenCalledTimes(1);
      // The next prompt resumes reads.
      stream.observe([{ line: 2, raw: { ...user.raw, timestamp: "2026-09-22T10:01:00Z" } }]);
      expect((await stream.update("working", undefined, 3000))?.preview?.turnStartedAt).toBe("2026-09-22T10:01:00Z");
      expect(pane).toHaveBeenCalledTimes(2);
    }
  });

  it("reports Copilot's thinking from its reasoning headers, never the reasoning itself", async () => {
    const copilot: Target = { ...target, source: "copilot" };
    let screen = "  ❯ Is my CI good?   10:38   ┃\n ⌄ Thought for 5s          ┃\n │ An older turn's reasoning  ┃";
    const pane = vi.fn(async () => screen);
    const stream = new TranscriptPreviewStream(copilot, pane);
    stream.observe([{ line: 0, raw: { type: "user.message", timestamp: start, data: { content: "Is my CI good?" } } }]);
    screen = " ⌄ Thought for 5s  ┃\n  ❯ Is my CI good?   10:38   ┃\n ⌄ Thinking   ┃\n │ private words   ┃";
    expect(await stream.update("working", undefined, 0)).toEqual({ preview: null });
    expect(stream.activity).toEqual({ verb: "Working", thinking: true });
    screen = "  ❯ Is my CI good?   10:38   ┃\n ⌄ Thought for 16s                ┃\n │ private words   ┃\n ● Shell  Run the checks";
    await stream.update("working", undefined, 600);
    expect(stream.activity).toEqual({ verb: "Working", thinking: false, thoughtFor: 16 });
    expect(JSON.stringify(stream.activity)).not.toContain("private");
    // A dialog's cursor row is not the turn's prompt.
    screen = "  ❯ Is my CI good?   10:38\n ⌄ Thought for 3s\n │ ❯ 1. Yes │";
    await stream.update("working", undefined, 1200);
    expect(stream.activity?.thoughtFor).toBe(3);
    stream.observe([{ line: 1, raw: { type: "session.idle", timestamp: start, data: {} } }]);
    expect(stream.activity).toBeUndefined();
    // One frame clears the phone's status; the pane is not read again.
    expect(await stream.update("working", undefined, 1800)).toEqual({ preview: null });
    expect(await stream.update("working", undefined, 2400)).toBeUndefined();
    expect(pane).toHaveBeenCalledTimes(3);
  });

  it("stops reading a Codex delta source after task_complete until the next turn starts", async () => {
    const codex: Target = { ...target, source: "codex" };
    const delta = vi.fn(async () => ({ turnStartedAt: start, text: "Streaming" }));
    const stream = new TranscriptPreviewStream(codex, async () => "", delta);
    stream.observe([{ line: 0, raw: { type: "event_msg", timestamp: start, payload: { type: "task_started" } } }]);
    expect(await stream.update("working", undefined, 0)).toEqual({ preview: { turnStartedAt: start, text: "Streaming", delta: "Streaming", streamed: true } });
    stream.observe([{ line: 1, raw: { type: "event_msg", timestamp: start, payload: { type: "task_complete" } } }]);
    expect(await stream.update("working", undefined, 600)).toEqual({ preview: null });
    expect(delta).toHaveBeenCalledTimes(1);
    stream.observe([{ line: 2, raw: { type: "event_msg", timestamp: start, payload: { type: "task_started" } } }]);
    await stream.update("working", undefined, 1200);
    expect(delta).toHaveBeenCalledTimes(2);
  });

  it("clears a Codex 0.157 commentary preview when its saved message precedes a shell call", async () => {
    const file = path.join(await scratch(), "rollout.jsonl");
    const row = (raw: object) => JSON.stringify(raw) + "\n";
    await writeFile(file, row({ type: "event_msg", timestamp: start, payload: { type: "task_started" } })
      + row({ type: "event_msg", payload: { type: "agent_message_delta", delta: "Checking files" } }));
    const history = new TranscriptReader(file, "codex");
    let live = { turnStartedAt: start, text: "Checking files" };
    const delta = vi.fn(async () => live);
    const stream = new TranscriptPreviewStream({ ...target, source: "codex" }, async () => "", delta);
    stream.observe((await history.read()).entries);
    expect(await stream.update("working", file, 0)).toEqual({ preview: { ...live, delta: live.text, streamed: true } });

    await appendFile(file, row({ type: "event_msg", payload: { type: "item_completed",
      item: { type: "AgentMessage", id: "msg-1", phase: "commentary", content: [{ type: "Text", text: "Checking files and running tests." }] } } })
      + row({ type: "response_item", payload: { type: "message", id: "msg-1", role: "assistant", phase: "commentary",
        content: [{ type: "output_text", text: "Checking files and running tests." }] } })
      + row({ type: "event_msg", payload: { type: "item_completed", item: { type: "CommandExecution", id: "shell-1",
        command: ["/bin/sh", "-lc", "pwd"], cwd: "/work/app", status: "completed", exit_code: 0, aggregated_output: "/work/app" } } }));
    const entries = (await history.read()).entries;
    expect(entries.some(entry => (entry.raw as any).payload?.role === "assistant")).toBe(true);
    expect(entries.some(entry => (entry.raw as any).payload?.name === "exec_command")).toBe(true);
    stream.observe(entries);
    // The delta source can lag behind the completed row while the turn stays working.
    expect(await stream.update("working", file, 600)).toEqual({ preview: null });
    expect(await stream.update("working", file, 1200)).toBeUndefined();
    live = { turnStartedAt: start, text: "The shell output is ready" };
    expect(await stream.update("working", file, 1800)).toEqual({ preview: { ...live, delta: live.text, streamed: true } });
  });

  it("clears at stop and does not resurrect a preview from unchanged terminal content", async () => {
    const pane = vi.fn(async () => "❯ Explain this\n⏺ Partial reply\n❯");
    const stream = new TranscriptPreviewStream(target, pane); stream.observe([user]);
    await stream.update("working", undefined, 0);
    expect(await stream.update("idle", undefined, 10, { ended: true })).toEqual({ preview: null });
    expect(await stream.update("working", undefined, 1000)).toBeUndefined();
    expect(pane).toHaveBeenCalledTimes(1);
    stream.observe([{ ...user, line: 2, raw: { ...user.raw, timestamp: "2026-09-22T10:01:00Z" } }]);
    expect((await stream.update("working", undefined, 1500))?.preview?.turnStartedAt).toBe("2026-09-22T10:01:00Z");
  });

  it("keeps Claude's unbulleted tool summaries out of the reply (Claude Code 2.1.x)", () => {
    // Recorded shape, 2026-09-24: the group summary sits indented under the
    // reply's own block, with no ⏺, and a running one carries its command.
    const running = "❯ Is it compatible\n⏺ Checking the app's minimum Hook version against what npm has:\n\n"
      + "  Running 1 shell command… \"minimumHook|minHook|requiredHook\" apps/\n  ios/Phren apps/ios/PhrenLive/Sources…\n\n✻ Nesting… (12s · ↓ 640 tokens)\n❯";
    expect(claudePanePreview(running, "Is it compatible")).toBe("Checking the app's minimum Hook version against what npm has:");
    const finished = "❯ Is it compatible\n⏺ Looked it up.\n\n  Called phren, ran 1 shell command\n\n⏺ Yes, npm has it.\n❯";
    expect(claudePanePreview(finished, "Is it compatible")).toBe("Yes, npm has it.");
    // Prose that merely starts with such a verb stays reply text.
    const prose = "❯ Is it compatible\n⏺ I checked:\n\n  Ran 3 tests and all passed on the Mini.\n❯";
    expect(claudePanePreview(prose, "Is it compatible")).toContain("Ran 3 tests and all passed");
  });

  it("keeps a running command's own rows out of the reply (recorded 2027-01-01)", () => {
    const prompt = "How is it going";
    const command = "  ⎿  $ cd ~/work/app\n     sed -i \"s/one/two/\" list.js\n     echo first part\n     echo second part … (34s · 7 lines)\n";
    const screen = (summary: string) => `❯ ${prompt}\n⏺ Now the small point, then the\n  server half.\n\n${summary}${command}\n✻ Nesting… (12s · ↓ 640 tokens)\n  ⎿  Tip: Use /btw to ask without interrupting\n     Claude\n                    4% until auto-compact\n❯`;
    for (const summary of ["  Running 1 shell command · 33s…\n", "  Calling phren, running 1 shell command · waiting for\n  auto mode check…\n",
      "  Running 4 shell commands · waiting for auto mode check…\n", "  Comparing both tables week by\n  week, read-only\n"]) {
      expect(claudePanePreview(screen(summary), prompt), summary).toBe("Now the small point, then the\nserver half.");
    }
    // The spinner's tip and the compaction hint alone leave the reply whole.
    const quiet = `❯ ${prompt}\n⏺ All done.\n\n  Second part.\n\n✻ Nesting… (2s)\n  ⎿  Tip: Use /btw to ask without interrupting\n     Claude\n                    4% until auto-compact\n❯`;
    expect(claudePanePreview(quiet, prompt)).toBe("All done.\n\nSecond part.");
  });

  it("reads Claude's own spinner verb and never previews a tool call line", async () => {
    const { claudeSpinnerVerb } = await import("./transcript-preview.js");
    expect(claudeSpinnerVerb("⏺ Reply\n✢ Pondering… (12s · ↑ 1.2k tokens · esc to interrupt)\n❯")).toBe("Pondering");
    expect(claudeSpinnerVerb("⏺ Reply\n❯")).toBeUndefined();
    expect(claudePanePreview("❯ Explain this\n⏺ Let me look.\n⏺ Bash(ls -la)\n  ⎿ file\n⏺ phren - search_knowledge (MCP)(query: \"x\")\n✻ Pondering… (3s)\n❯", "Explain this"))
      .toBe("Let me look.");
    // Collapsed tool groups and the titled rule above the input box are chrome.
    expect(claudePanePreview("❯ Explain this\n⏺ Reading now.\n⏺ Calling phren, running 1 shell command…\n  ⎿  $ ls\n✽ Precipitating… (49s)\n───── Docs refresh ─\n❯\n─────", "Explain this"))
      .toBe("Reading now.");
    // Claude's sub-agent group: a running line and its tree never reach the preview.
    expect(claudePanePreview("❯ Explain this\n⏺ Starting the first wave.\n⏺ Running 2 agents…\n   ├─ Plan 1.4: failures · 0 tool uses\n   └─ Plan 1.5: tests · 0 tool uses\n✻ Spinning… (54s)\n❯", "Explain this"))
      .toBe("Starting the first wave.");
    // A narrow pane: the titled rule keeps one dash, and a running call carries a suffix.
    expect(claudePanePreview("❯ Explain this\n⏺ Filing it:\n⏺ Calling phren… (ctrl+o to expand)\n✢ Crunching… (26s)\n Docs refresh on the release branch not in co… ─\n❯\n─────", "Explain this"))
      .toBe("Filing it:");
    // A narrow pane wraps the next call's description; its command under
    // "⎿" wraps too. Neither is reply text (seen on the phone, 2026-09-24).
    const pane = [
      "❯ And I didn't use the words retire",
      "⏺ Agreed. \"Retirement\" claims Billing Portal is going away, which",
      "  hasn't been decided. First, checking where the word shows up:",
      "",
      "⏺ Finding retire wording around Billing",
      "  Portal reports",
      "  ⎿  $ grep -rn -i \"retire\" src docs --include=*.ts",
      "     --include=*.tsx --include=*.md | command",
      "     grep -v -i \"retired_\\|RETIRED_LEGACY\"",
      "✶ Fiddle-faddling… (14s · ↓ 663 tokens)",
      "❯",
    ].join("\n");
    expect(claudePanePreview(pane, "And I didn't use the words retire"))
      .toBe("Agreed. \"Retirement\" claims Billing Portal is going away, which hasn't been decided. First, checking where the word shows up:");
  });

  it("parses Claude's whole spinner line into its verb, time, tokens and thinking state", async () => {
    const { parseClaudeSpinnerLine, claudeSpinner } = await import("./transcript-preview.js");
    expect(parseClaudeSpinnerLine("✢ Pondering… (12s · ↑ 1.2k tokens · esc to interrupt)"))
      .toEqual({ verb: "Pondering", elapsed: 12, tokens: { count: 1200, direction: "up" }, thinking: false });
    expect(parseClaudeSpinnerLine("✽ Precipitating… (49s · thought for 4s)"))
      .toEqual({ verb: "Precipitating", elapsed: 49, thinking: false, thoughtFor: 4 });
    expect(parseClaudeSpinnerLine("✢ Crunching… (26s · ↓ 864 tokens)"))
      .toEqual({ verb: "Crunching", elapsed: 26, tokens: { count: 864, direction: "down" }, thinking: false });
    expect(parseClaudeSpinnerLine("* Whirlpooling… (27s · ↓ 2.3k tokens · thinking)"))
      .toEqual({ verb: "Whirlpooling", elapsed: 27, tokens: { count: 2300, direction: "down" }, thinking: true });
    expect(parseClaudeSpinnerLine("✻ Brewing… (1h 2m 3s · ↓ 12.4k tokens)")?.elapsed).toBe(3723);
    expect(parseClaudeSpinnerLine("✻ Working… (esc to interrupt)")).toEqual({ verb: "Working", thinking: false });
    // Reply text that merely looks like a bullet is not a spinner.
    expect(parseClaudeSpinnerLine("* Update the docs (see below)")).toBeUndefined();
    expect(parseClaudeSpinnerLine("* Reading… (the file)")).toBeUndefined();
    expect(claudeSpinner("⏺ Reply\n✻ Old… (3s)\n* Whirlpooling… (34s · ↓ 3.1k tokens · thinking)\n❯")?.verb).toBe("Whirlpooling");
  });

  it("sends a frame when the spinner's tokens or thinking change, never for the clock alone", async () => {
    let spinner = "✢ Crunching… (26s · ↓ 864 tokens)";
    const pane = vi.fn(async () => `❯ Explain this\n⏺ Reading\n${spinner}\n❯`);
    const stream = new TranscriptPreviewStream(target, pane);
    stream.observe([user]);
    expect(await stream.update("working", undefined, 0)).toEqual({ preview: { turnStartedAt: start, text: "Reading" } });
    expect(stream.activity).toEqual({ verb: "Crunching", elapsed: 26, tokens: { count: 864, direction: "down" }, thinking: false });
    spinner = "✢ Crunching… (27s · ↓ 864 tokens)";
    expect(await stream.update("working", undefined, 600)).toBeUndefined();
    spinner = "✢ Crunching… (28s · ↓ 1.1k tokens · thinking)";
    expect(await stream.update("working", undefined, 1200)).toEqual({ preview: { turnStartedAt: start, text: "Reading" } });
    expect(stream.activity).toMatchObject({ tokens: { count: 1100 }, thinking: true });
    await stream.update("idle", undefined, 2000, { ended: true });
    expect(stream.activity).toBeUndefined();
  });

  it("never previews a spinner line whatever its glyph", () => {
    expect(claudePanePreview("❯ Explain this\n⏺ Checking.\n* Whirlpooling… (27s · ↓ 2.3k tokens · thinking)\n❯", "Explain this"))
      .toBe("Checking.");
    expect(claudePanePreview("❯ Explain this\n⏺ Checking.\n✦ Pondering… (12s · ↑ 1.2k tokens)\n❯", "Explain this"))
      .toBe("Checking.");
    // A reply's own bullet stays.
    expect(claudePanePreview("❯ Explain this\n⏺ Two things:\n  * first (a)\n  * second\n❯", "Explain this"))
      .toBe("Two things:\n* first (a)\n* second");
  });

  it("keeps a reply's own line that starts like a tool summary", () => {
    for (const line of ["Ran 12 tests · all passed", "Updated 4 files · two of them by hand"])
      expect(claudePanePreview(`❯ Explain this\n⏺ Done.\n  ${line}\n  Next I push it.\n❯`, "Explain this")).toBe(`Done.\n${line}\nNext I push it.`);
  });

  it("strips chrome, prompts and spinners without showing old replies or tool output", () => {
    expect(claudePanePreview("❯ Previous\n⏺ Old reply\n❯ Explain this\n✻ Thinking…\n❯", "Explain this")).toBe("");
    expect(claudePanePreview("⏺ Old reply\n❯", "Explain this")).toBe("");
    expect(claudePanePreview("❯ Explain this\n│⏺ New reply⠋│\n│  with another line│\n⎿ Tool result\n✻ Thinking…\n❯ typed draft\nfooter", "Explain this"))
      .toBe("New reply\nwith another line");
  });

  const backgroundNotices = ["", "● ", "⏺ ", "  ⎿ "].flatMap(prefix =>
    ["completed", "failed with exit code 1", "failed with exit code 137", "was killed", "stopped"]
      .map(status => ({ prefix, status })));
  it.each(backgroundNotices)("keeps a background-command notice out of the reply: $prefix / $status", ({ prefix, status }) => {
    const pane = [
      "❯ Explain this",
      "● Checking CI.",
      `${prefix}Background command "Merge #689 once CI is green" ${status}`,
      "❯",
    ].join("\n");
    expect(claudePanePreview(pane, "Explain this")).toBe("Checking CI.");
  });

  it("treats a background-command notification alone as no reply", () => {
    expect(claudePanePreview([
      "❯ Explain this",
      '● Background command "Merge #689 once CI is green" failed with exit code 1',
      "❯",
    ].join("\n"), "Explain this")).toBe("");
  });

  it("does not leak a wrapped background-command title into the reply", () => {
    expect(claudePanePreview([
      "❯ Explain this",
      "● Checking CI.",
      'Background command "Merge #689 once CI',
      '  is green" failed with exit code 1',
      "❯",
    ].join("\n"), "Explain this")).toBe("Checking CI.");
  });

  it("suppresses every notice payload until a fresh reply marker, keeping the reply before it", () => {
    const screen = (header: string, reply: boolean) => [
      "❯ Explain this",
      "● Checking CI.",
      header,
      "  private-or-status-payload",
      ...(reply ? ["● The parser fix is ready.", "  It preserves real reply text."] : []),
      "❯",
    ].join("\n");
    for (const header of [
      "● Monitor event: CI changed",
      "● Agent review-worker completed",
      "● SessionStart hook succeeded",
      "Hook output:",
      "Interrupted by user",
      "Conversation compacted",
      "accept edits on (shift+tab to cycle)",
    ]) {
      const noticeOnly = claudePanePreview(screen(header, false), "Explain this");
      expect(noticeOnly).toBe("Checking CI.");
      expect(noticeOnly).not.toContain("private-or-status-payload");
      expect(claudePanePreview(screen(header, true), "Explain this"))
        .toBe("The parser fix is ready.\nIt preserves real reply text.");
    }
    // A task-notification XML echo and its delivery instructions are a notice block.
    expect(claudePanePreview([
      "❯ Explain this",
      "● Checking CI.",
      "● <task-notification>",
      "  <task-id>merge-689</task-id>",
      "  <status>failed</status>",
      "  <summary>CI failed</summary>",
      "  </task-notification>",
      "  Read the output file to retrieve the result.",
      "❯",
    ].join("\n"), "Explain this")).toBe("Checking CI.");
  });

  // Reconstructed fixtures, 2026-11-01: the owner screenshot (06:25) emitted the
  // wrapped background-command line as the streaming reply under a cursor bar;
  // the Monitor/compaction/hook lines are Claude Code 2.1.316 session
  // 6344b61f's JSONL rows (14:18-14:24 and its compact_boundary at 02:54),
  // with paths and task names redacted to their public shape. These are not
  // raw pane bytes; the real ANSI capture follows in its own test.
  it("keeps reconstructed background, Monitor, compaction and hook screens out of the reply", () => {
    expect(claudePanePreview([
      "❯ Explain this",
      'Background command "Merge #689 once CI',
      'is green" failed with exit code 1',
      "❯",
    ].join("\n"), "Explain this")).toBe("");
    expect(claudePanePreview([
      "❯ Explain this",
      "● Checking CI.",
      '● Monitor event: "Worker exits (680/681/682 Hook + iOS)"',
      "  <event>bug-longchat exited: 0</event>",
      "  If this event is something the user would act on now, send a PushNotification.",
      "❯",
    ].join("\n"), "Explain this")).toBe("Checking CI.");
    expect(claudePanePreview([
      "❯ Explain this",
      "● Checking CI.",
      "Conversation compacted",
      "  (auto) 310504 tokens → 14569 tokens",
      "❯",
    ].join("\n"), "Explain this")).toBe("Checking CI.");
    expect(claudePanePreview([
      "❯ Explain this",
      "● Checking CI.",
      "UserPromptSubmit hook success: ◆ phren · phren · 3 results",
      "  <phren-context>",
      "  1 finding",
      "  </phren-context>",
      "❯",
    ].join("\n"), "Explain this")).toBe("Checking CI.");
  });

  // Real Claude Code pane capture, 2026-11-01 06:48
  // (.scratch/real-pane-ansi.txt), trimmed to one reply block and its two
  // adjacent Monitor notices; intervening turns were removed and a neutral
  // prompt line added to anchor the block. The SGR styling, the ⏺ markers and
  // indentation are verbatim.
  it("keeps real Claude pane Monitor notices out of the reply (ANSI capture)", () => {
    const R = "\x1b[0m", W = "\x1b[38;2;255;255;255m", G = "\x1b[38;2;153;153;153m";
    const pane = [
      "❯ Review the stray-text fix",
      `${R}${W}⏺ ${R}The stray-text fix now passes my checks: typecheck is clean and all 230 transcript tests pass. That's the one where Claude's notices showed up as the reply being written. It's back with\r`,
      "  Codex for a second review.\r",
      `${R}${W}⏺ ${R}Monitor event: review-hook-checkpointturn exited: 0${R}${G} · Worker exits (diagnoses, cleanups, reviews)${R}\r`,
      `${R}${W}⏺ ${R}Monitor event: rereview-hook-previewchrome exited: 0${R}${G} · Worker exits (diagnoses, cleanups, reviews)${R}\r`,
      "❯",
    ].join("\n");
    const text = claudePanePreview(pane, "Review the stray-text fix");
    expect(text).toContain("The stray-text fix now passes my checks");
    expect(text).toContain("Codex for a second review.");
    expect(text).not.toContain("Monitor event");
    expect(text).not.toContain("review-hook-checkpointturn");
    expect(text).not.toContain("rereview-hook-previewchrome");
  });

  it("prefers Codex deltas and never reads the pane, including an empty delta stream", async () => {
    const pane = vi.fn(async () => "terminal text");
    const delta = vi.fn().mockResolvedValueOnce({ turnStartedAt: start, text: "Delta one" })
      .mockResolvedValueOnce({ turnStartedAt: start, text: "Delta one two" }).mockResolvedValue(null);
    const stream = new TranscriptPreviewStream({ ...target, source: "codex" }, pane, delta);
    expect((await stream.update("working", undefined, 0))?.preview?.text).toBe("Delta one");
    expect((await stream.update("working", undefined, 500))?.preview?.text).toBe("Delta one two");
    expect(await stream.update("working", undefined, 1000)).toEqual({ preview: null });
    expect(pane).not.toHaveBeenCalled();
  });

  it("keeps an anchored reply growing after wrapping and scrolling", () => {
    expect(claudePanePreview("❯ Explain this long\n  prompt that wraps\n⏺ First line\n  Second line\n❯", "Explain this long prompt that wraps"))
      .toBe("First line\nSecond line");
    expect(claudePanePreview("  Second line\n  Third line\n✻ Working (esc to interrupt)", "Explain this", "First line\nSecond line"))
      .toBe("First line\nSecond line\nThird line");
    expect(claudePanePreview("unrelated pane chrome\n❯", "Explain this", "First line\nSecond line"))
      .toBe("First line\nSecond line");
  });

  it("reads public Codex rollout deltas without putting them in history", async () => {
    const file = path.join(await scratch(), "rollout.jsonl");
    const rows = [
      { type: "event_msg", timestamp: start, payload: { type: "task_started" } },
      { type: "event_msg", payload: { type: "agent_message_delta", delta: "Hello" } },
      { type: "event_msg", payload: { type: "agent_reasoning_delta", delta: "Private" } },
    ];
    await writeFile(file, rows.map(row => JSON.stringify(row)).join("\n") + "\n");
    const delta = new CodexRolloutPreview();
    expect(await delta.read(file)).toEqual({ turnStartedAt: start, text: "Hello" });
    await appendFile(file, JSON.stringify({ type: "event_msg", payload: { type: "agent_message_delta", delta: " world" } }) + "\n");
    expect((await delta.read(file))?.text).toBe("Hello world");
    const history = new TranscriptReader(file, "codex");
    expect(JSON.stringify(await history.read())).not.toContain("Hello");
    await appendFile(file, JSON.stringify({ type: "response_item", payload: { type: "message", role: "assistant", content: "Hello world" } }) + "\n");
    expect(await delta.read(file)).toBeNull();
    expect((await history.read()).entries).toHaveLength(1);
  });

  it("OpenCode text deltas stay ephemeral until the message completes", async () => {
    const root = await scratch(); vi.stubEnv("PHREN_PATH", root); vi.useFakeTimers();
    const pluginPath = new URL("../../plugins/opencode/phren-transcript.js", import.meta.url).href;
    const { PhrenTranscriptPlugin } = await import(/* @vite-ignore */ pluginPath);
    const plugin = await PhrenTranscriptPlugin();
    const sessionID = "ses_preview";
    const event = (type: string, properties: Record<string, unknown>) => plugin.event({ event: { type, properties: { sessionID, ...properties } } });
    await event("message.updated", { info: { id: "u1", role: "user", time: { created: Date.parse(start) } } });
    await event("message.part.updated", { part: { id: "up", messageID: "u1", type: "text", text: "Explain this" } });
    await event("message.updated", { info: { id: "a1", role: "assistant", time: { created: Date.parse(start) + 1 } } });
    await event("message.part.updated", { part: { id: "ap", messageID: "a1", type: "text", text: "Hello" } });
    await vi.advanceTimersByTimeAsync(250);
    const file = path.join(root, ".runtime", "sessions", `${"opencode-" + sessionID}.events.jsonl`);
    expect(JSON.parse(await readFile(file + ".preview.json", "utf8"))).toEqual({ turnStartedAt: start, text: "Hello" });
    expect(await readFile(file, "utf8")).not.toContain("Hello");
    await event("message.part.delta", { messageID: "a1", partID: "ap", field: "text", delta: " world" });
    await vi.advanceTimersByTimeAsync(250);
    expect(JSON.parse(await readFile(file + ".preview.json", "utf8")).text).toBe("Hello world");
    await event("message.updated", { info: { id: "a1", role: "assistant", finish: "stop", time: { created: Date.parse(start) + 1, completed: Date.parse(start) + 2000 } } });
    await vi.advanceTimersByTimeAsync(250);
    await expect(readFile(file + ".preview.json")).rejects.toThrow();
    expect((await new TranscriptReader(file, "opencode").read()).entries).toHaveLength(2);
    expect(await readFile(file, "utf8")).toContain("Hello world");
  });
});

describe("streamed preview deltas", () => {
  const phren: Target = { ...target, source: "phren", session: "0b6f3c2e-5d1a-4c7e-9f20-3a8b1c4d5e6f" };
  const growing = (texts: (string | null)[]) => {
    let index = 0;
    return vi.fn(async () => { const text = texts[Math.min(index++, texts.length - 1)]; return text === null ? null : { turnStartedAt: start, text }; });
  };

  it("sends deltas in order that add up to the text, each relative to the last frame this socket sent", async () => {
    const stream = new TranscriptPreviewStream({ ...target, source: "codex" }, async () => "", growing(["Hel", "Hello", "Hello, wor", "Hello, world."]));
    const frames = [];
    for (const at of [0, 100, 500, 1000]) {
      const frame = await stream.update("working", undefined, at);
      if (frame?.preview) frames.push(frame.preview);
    }
    // The 100 ms read was throttled, so the next frame carries both reads' text.
    expect(frames.map(frame => frame.delta)).toEqual(["Hel", "lo, wor", "ld."]);
    expect(frames.every(frame => frame.streamed === true)).toBe(true);
    expect(frames.map(frame => frame.delta).join("")).toBe(frames.at(-1)!.text);
  });

  it("ends a block with preview null, and a new block in the same turn starts its deltas over", async () => {
    const stream = new TranscriptPreviewStream({ ...target, source: "opencode" }, async () => "", growing(["Checking", null, "Done: two files"]));
    expect((await stream.update("working", "f", 0))?.preview).toMatchObject({ text: "Checking", delta: "Checking" });
    expect(await stream.update("working", "f", 500)).toEqual({ preview: null });
    expect((await stream.update("working", "f", 1000))?.preview).toEqual({ turnStartedAt: start, text: "Done: two files", delta: "Done: two files", streamed: true });
  });

  it("starts a reconnected socket with the whole text so far, then continues with deltas", async () => {
    const source = growing(["The answer", "The answer is 42", "The answer is 42, because"]);
    const first = new TranscriptPreviewStream(phren, async () => "", source);
    expect((await first.update("working", "f", 0))?.preview?.delta).toBe("The answer");
    // The phone's socket drops and it opens a new one mid-reply.
    const second = new TranscriptPreviewStream(phren, async () => "", source);
    expect((await second.update("working", "f", 0))?.preview).toEqual({ turnStartedAt: start, text: "The answer is 42", delta: "The answer is 42", streamed: true });
    expect((await second.update("working", "f", 500))?.preview?.delta).toBe(", because");
  });

  it("never marks Claude's terminal text as streamed", async () => {
    const stream = new TranscriptPreviewStream(target, async () => "❯ Explain this\n⏺ Partial reply\n❯");
    stream.observe([user]);
    const frame = await stream.update("working", undefined, 0);
    expect(frame?.preview).toEqual({ turnStartedAt: start, text: "Partial reply" });
  });

  it("streams phren agent's sidecar and drops it once the message lands in the event log", async () => {
    const root = await scratch(); vi.stubEnv("PHREN_PATH", root);
    // Where phren-agent keeps its event logs (the CLI's sessionsDir).
    await mkdir(path.join(root, ".sessions"));
    const file = path.join(root, ".sessions", `session-${phren.session}.events.jsonl`);
    const row = (raw: object) => JSON.stringify(raw) + "\n";
    await writeFile(file, row({ type: "header", version: 1, sessionId: phren.session, cwd: root, createdAt: start })
      + row({ seq: 0, time: start, type: "user/message", data: { message: { role: "user", content: "What is 6 x 7?" }, source: "user", turn: 0 } }));
    expect(await transcriptPath("phren", phren.session)).toBe(await realpath(file));
    const history = new TranscriptReader(file, "phren");
    const stream = new TranscriptPreviewStream(phren, async () => { throw new Error("never the pane"); });
    stream.observe((await history.read()).entries);
    expect(await stream.update("working", file, 0)).toBeUndefined();
    await writeFile(file + ".preview.json", JSON.stringify({ turnStartedAt: start, text: "It is" }));
    expect(await readDeltaPreview(phren, file)).toEqual({ turnStartedAt: start, text: "It is" });
    expect((await stream.update("working", file, 500))?.preview).toEqual({ turnStartedAt: start, text: "It is", delta: "It is", streamed: true });
    await writeFile(file + ".preview.json", JSON.stringify({ turnStartedAt: start, text: "It is 42." }));
    expect((await stream.update("working", file, 1000))?.preview?.delta).toBe(" 42.");
    // The message is logged before the sidecar goes: a tick between the two
    // must not show the finished text as a preview again.
    await appendFile(file, row({ seq: 1, time: start, type: "assistant/message", data: { message: { role: "assistant", content: [{ type: "text", text: "It is 42." }] }, stop_reason: "end_turn", turn: 0 } }));
    stream.observe((await history.read()).entries);
    expect(await stream.update("working", file, 1500)).toEqual({ preview: null });
    await rm(file + ".preview.json");
    expect(await stream.update("working", file, 2000)).toBeUndefined();
  });
});

describe("unwrapTerminalLines", () => {
  it("joins a paragraph the terminal wrapped at the pane width", () => {
    const pane = [
      "You mean the project's Code section. Right now it",
      "lists indexed files and symbols, but you can't open",
      "a file and read it.",
      "",
      "Starting a worker on it:",
    ];
    expect(unwrapTerminalLines(pane)).toBe(
      "You mean the project's Code section. Right now it lists indexed files and symbols, but you can't open a file and read it.\n\nStarting a worker on it:");
  });

  it("keeps list items, their wrapped continuations, short lines and fenced code apart", () => {
    const pane = [
      "Three things changed in the chat screen today:",
      "- the header keeps the branch beside a very long",
      "  project name",
      "- taps land",
      "```",
      "const answer = computeTheAnswerForTheWholeScreen(42)",
      "return answer",
      "```",
      "Done.",
    ];
    expect(unwrapTerminalLines(pane).split("\n")).toEqual([
      "Three things changed in the chat screen today:",
      "- the header keeps the branch beside a very long project name",
      "- taps land",
      "```",
      "const answer = computeTheAnswerForTheWholeScreen(42)",
      "return answer",
      "```",
      "Done.",
    ]);
  });
});

describe("Claude's bold in the pane preview", () => {
  const E = "\x1b";
  it("turns SGR bold into Markdown with whitespace outside the markers", () => {
    expect(claudeBoldMarkdown(`  - ${E}[0m${E}[1mHere: ${E}[0madded to ${E}[0m${E}[38;2;177;185;249m~/.ssh${E}[0m\r`))
      .toBe("  - **Here:** added to ~/.ssh");
    // A color change inside a bold run keeps one run; 38;5;1 is a color, not bold.
    expect(claudeBoldMarkdown(`${E}[1mone ${E}[38;5;1mtwo${E}[0m ${E}[38;5;1mred${E}[0m`)).toBe("**one two** red");
    expect(claudeBoldMarkdown(`${E}[1m   ${E}[22mplain`)).toBe("   plain");
  });

  it("keeps a wrapped bold list item's Markdown and still drops tool lines", () => {
    const pane = [
      `❯ Solve all of those above`,
      `${E}[0m⏺ Understood. That means three more pieces:`,
      ``,
      `  1. ${E}[0m${E}[1mMake the missing numbers real${E}[0m instead of leaving them out: people new`,
      `  and left this week.`,
      `  2. ${E}[0m${E}[1mScreenshot the healthy, live and empty overview cards on the page by${E}[0m`,
      `  ${E}[0m${E}[1mloading${E}[0m realistic connected sample data, which stays here.`,
      `${E}[0m${E}[38;2;78;186;101m⏺ ${E}[0m${E}[1mAgent${E}[0m(Record the missing numbers)`,
      `  ⎿  Backgrounded agent`,
      `✻ Shimmying… (14s · ↓ 841 tokens)`,
      `❯`,
    ].join("\r\n");
    expect(claudePanePreview(pane, "Solve all of those above")).toBe([
      "Understood. That means three more pieces:",
      "",
      "1. **Make the missing numbers real** instead of leaving them out: people new and left this week.",
      "2. **Screenshot the healthy, live and empty overview cards on the page by** **loading** realistic connected sample data, which stays here.",
    ].join("\n"));
  });
});

describe("Claude Code screen text", () => {
  it("keeps the update notice out of a streaming reply", () => {
    const pane = [
      "❯ Why is it stuck",
      "⏺ That message did reach me. The phone is still showing its own copy because",
      "  it only clears that copy when the transcript has the same text, so the copy",
      "  never",
      "",
      "                                                    ✔ Update installed · Restart to update",
      "✻ Spelunking… (6s · thought for 2s)",
      "❯",
    ].join("\n");
    const text = claudePanePreview(pane, "Why is it stuck");
    expect(text).not.toMatch(/Update installed|Restart to update/);
    expect(text.endsWith("so the copy never")).toBe(true);
  });

  it("recognizes status, tip and hint lines but not reply text that mentions them", () => {
    for (const line of ["✔ Update installed · Restart to update", "✗ Auto-update failed", "Tip: Use /memory to edit", "⏵⏵ auto-accept edits on (shift+tab to cycle)", "※ Run /doctor for details"]) {
      expect(claudeChrome(line)).toBe(true);
    }
    for (const line of ["The update check passed.", "I will restart the server next.", "Tips are in the README."]) {
      expect(claudeChrome(line)).toBe(false);
    }
  });
});

describe("Claude transcript landing and classification", () => {
  it("clears a landed block inside the scrape throttle and accepts only a later block", async () => {
    const file = path.join(await scratch(), "session.jsonl");
    const reader = new TranscriptReader(file, "claude");
    const stream = new TranscriptPreviewStream(target, async () => screen);
    let screen = "❯ Explain this\n⏺ Block A is done.\n❯";
    await writeFile(file, JSON.stringify(user.raw) + "\n");
    stream.observe((await reader.read()).entries);
    expect(await stream.update("working", file, 0)).toEqual({ preview: { turnStartedAt: start, text: "Block A is done." } });
    await appendFile(file, JSON.stringify({ type: "assistant", uuid: "a1", timestamp: start,
      message: { role: "assistant", content: [{ type: "text", text: "Block A is done." }], stop_reason: "tool_use" } }) + "\n");
    stream.observe((await reader.read()).entries);
    // The append at 100 ms must carry its clear, without another pane scrape.
    expect(await stream.update("working", file, 100)).toEqual({ preview: null });
    screen = "❯ Explain this\n⏺ Block B begins.\n❯";
    expect(await stream.update("working", file, 500)).toEqual({ preview: { turnStartedAt: start, text: "Block B begins." } });
    screen = "❯ Explain this\n⏺ Block A is done.\n❯";
    expect(await stream.update("working", file, 1000)).toBeUndefined();
  });

  it("keeps internal origins private while preserving tool results and image-only owner boundaries", async () => {
    const file = path.join(await scratch(), "session.jsonl"), reader = new TranscriptReader(file, "claude");
    let screen = "❯ Explain this\n⏺ Accepted reply\n❯";
    const stream = new TranscriptPreviewStream(target, async () => screen);
    await writeFile(file, JSON.stringify(user.raw) + "\n"); stream.observe((await reader.read()).entries);
    expect((await stream.update("working", file, 0))?.preview?.text).toBe("Accepted reply");
    for (const kind of ["auto-continuation", "scheduled"]) {
      await appendFile(file, JSON.stringify({ type: "user", timestamp: "2026-11-01T15:00:02.000Z", origin: { kind }, message: { role: "user", content: "PRIVATE automatic instructions" } }) + "\n");
    }
    await appendFile(file, JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "tool output" }] } }) + "\n");
    const page = await reader.read();
    expect(JSON.stringify(page)).not.toContain("PRIVATE");
    expect(page.entries.some(entry => JSON.stringify(entry).includes("tool_result"))).toBe(true);
    stream.observe(page.entries);
    expect(await stream.update("working", file, 500)).toBeUndefined();
    await appendFile(file, JSON.stringify({ type: "user", timestamp: "2026-11-01T15:00:03.000Z", message: { role: "user", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: "aGVsbG8=" } }] } }) + "\n");
    stream.observe((await reader.read()).entries);
    expect(await stream.update("working", file, 550)).toEqual({ preview: null });
    // No verified text anchor for the image: an arbitrary pane prompt cannot seed it.
    screen = "❯ Unrelated prompt\n⏺ Stale reply\n❯";
    expect(await stream.update("working", file, 1000)).toBeUndefined();
  });
});
