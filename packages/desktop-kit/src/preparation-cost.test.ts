import { afterEach, describe, expect, it, vi } from "vitest";
import { chatMessage } from "./message.js";
import { ChatTranscriptPreparation, ToolOutputPreview, ToolPresentationCache } from "./timeline.js";
import { AgentChatHistory } from "./history.js";
import type { TranscriptFrame, TranscriptMessage } from "./transcript.js";
import { ToolPresentation } from "./tool-presentation.js";

afterEach(() => { vi.restoreAllMocks(); });

const row = (line: number, fields: object): TranscriptMessage =>
  ({ ...chatMessage({ id: String(line), line, role: "tool", text: "", ...fields }), localCommand: null, isToolResult: false, isChange: false, isCompaction: false, ...fields }) as TranscriptMessage;

describe("the cost of one more row in a long transcript", () => {
  it("decodes each call once, past the size of the content cache", () => {
    const messages = Array.from({ length: 1_400 }, (_, i) => i % 2 === 0
      ? row(i, { title: "Bash", toolCallID: `c${i}`, text: JSON.stringify({ command: `make step-${i}` }) })
      : row(i, { title: "Tool result", isToolResult: true, toolCallID: `c${i - 1}`, text: "ok" }));
    const preparation = new ChatTranscriptPreparation();
    preparation.update(messages);
    const first = messages.map((message) => ToolPresentationCache.value(message));
    const decoded = vi.spyOn(ToolPresentation, "of");
    preparation.update([...messages, row(1_400, { role: "assistant", text: "Done." })]);
    expect(decoded).not.toHaveBeenCalled();
    expect(messages.every((message, i) => ToolPresentationCache.value(message) === first[i])).toBe(true);
  });

  it("sizes each retained message once, not on every frame", () => {
    let reads = 0;
    const counted = (line: number) => Object.defineProperty(row(line, { role: "assistant" }), "text", { get: () => { reads += 1; return "text"; } });
    const frame = (kind: string, messages: TranscriptMessage[], totalLines: number) =>
      ({ kind, source: "claude", messages, progressEvents: [], queueEvents: [], startLine: messages[0].line, totalLines, hasMore: false, reset: false, replacesConversation: false }) as unknown as TranscriptFrame;
    const history = new AgentChatHistory();
    history.receive(frame("backlog", Array.from({ length: 500 }, (_, i) => counted(i)), 500));
    reads = 0;
    for (let i = 500; i < 510; i++) history.receive(frame("append", [counted(i)], i + 1));
    expect(history.messages).toHaveLength(510);
    expect(reads).toBeLessThanOrEqual(20);
  });

  it("previews a long output from its start only, with whole characters", () => {
    const family = "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}";
    expect(new ToolOutputPreview(family.repeat(5), 6, 3)).toEqual({ text: `${family.repeat(3)}…`, truncated: true });
    expect(new ToolOutputPreview(family.repeat(3), 6, 3)).toEqual({ text: family.repeat(3), truncated: false });
    let read = 0;
    const segment = Intl.Segmenter.prototype.segment;
    vi.spyOn(Intl.Segmenter.prototype, "segment").mockImplementation(function (this: Intl.Segmenter, text: string) {
      const parts = segment.call(this, text);
      return { *[Symbol.iterator]() { for (const part of parts) { read += 1; yield part; } } } as unknown as Intl.Segments;
    });
    expect(new ToolOutputPreview("x".repeat(60_000), 6, 640).truncated).toBe(true);
    expect(read).toBe(641);
  });
});
