import { createHash } from "node:crypto";
import { once } from "node:events";
import { createWriteStream } from "node:fs";

export interface LongTranscriptOptions {
  /** Rows to write. */
  entries: number;
  /** Approximate file size; pictures and large tool results fill it. */
  bytes: number;
  session?: string;
}

const WORDS = "alpha bravo carbon delta ember fjord garnet harbor indigo jasper kelp lumen maple nectar onyx pebble quartz river sable timber umber velvet willow yarrow zephyr".split(" ");

/** A small repeatable generator, so two runs write the same file. */
function sequence(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/**
 * Write a Claude Code transcript of any length from invented content: turns of
 * a prompt, tool calls with results, replies, and the bookkeeping rows a
 * person never sees, some of them large. A result's text is repeated in
 * `toolUseResult`. Pictures of up to 3 MB a row come in bursts, one of them in
 * the newest turn: a page there holds far more bytes than it shows.
 */
export async function writeLongTranscript(file: string, options: LongTranscriptOptions): Promise<{ entries: number; bytes: number; pictures: number }> {
  const random = sequence(1153), out = createWriteStream(file);
  const session = options.session ?? "00000000-0000-4000-8000-000000001153";
  // A megabyte of text and of picture-like base64 to cut pieces from.
  let text = "";
  while (text.length < 1_048_576) text += WORDS[Math.floor(random() * WORDS.length)] + (random() < 0.12 ? "\n" : " ");
  let noise = "";
  for (let i = 0; noise.length < 2_097_152; i++) noise += createHash("sha512").update(`sample ${i}`).digest("base64").replaceAll("=", "A");
  const piece = (source: string, length: number) => {
    const at = Math.floor(random() * Math.max(1, source.length - length));
    return source.slice(at, at + length);
  };

  let written = 0, row = 0, pictures = 0, prompt = 0, message = 0;
  const start = Date.UTC(2026, 0, 1);
  const write = async (value: Record<string, unknown>) => {
    const line = JSON.stringify({ ...value, uuid: `row-${row}`, timestamp: new Date(start + row * 20_000).toISOString(), sessionId: session, cwd: "/sample/project", gitBranch: "main" }) + "\n";
    written += line.length; row++;
    if (!out.write(line)) await once(out, "drain");
  };
  const assistant = (content: unknown[], stop = "tool_use") => write({ type: "assistant",
    message: { id: `msg-${message++}`, role: "assistant", model: "sample-model", content, stop_reason: stop, usage: { input_tokens: 1_000, output_tokens: 200 } } });

  // A turn is about 60 rows. Every 100th turn and the last few take pictures.
  const largest = Math.min(2_000_000, options.bytes / 230);
  while (row < options.entries) {
    const burst = prompt % 100 === 12 || options.entries - row < 200;
    const promptId = `prompt-${prompt++}`;
    await write({ type: "user", promptId, message: { role: "user", content: `Sample request ${prompt}: ${piece(text, 160)}` } });
    for (let step = 0; step < 24 && row < options.entries - 1; step++) {
      const id = `call-${row}`;
      if (step % 8 === 5) await write({ type: "attachment", attachment: { type: "hook_additional_context", content: [piece(text, 600)] } });
      if (step % 4 === 3) await write({ type: "progress", data: { type: "sample_progress", detail: piece(text, 200) } });
      await assistant([{ type: "text", text: `Step ${step + 1}. ${piece(text, 240)}` },
        { type: "tool_use", id, name: "Bash", input: { command: `sample-tool --step ${step}`, description: "Run a sample step" } }]);
      const picture = burst && step % 4 === 1;
      if (picture) {
        pictures++;
        const data = piece(noise, Math.floor(largest * (0.15 + 0.85 * random()) / 4) * 4);
        await write({ type: "user", promptId, toolUseResult: { type: "image", file: { base64: data.slice(0, Math.floor(data.length / 8) * 4), type: "image/png" } },
          message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: [{ type: "image", source: { type: "base64", media_type: "image/png", data } }] }] } });
      } else {
        // Mostly short output with a long tail; its average follows the size left.
        const share = Math.max(200, (options.bytes - written) / Math.max(1, options.entries - row));
        const output = piece(text, Math.min(900_000, Math.floor(100 + share * 0.09 / Math.max(0.01, random()))));
        await write({ type: "user", promptId, toolUseResult: { stdout: output, stderr: "", interrupted: false },
          message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: output }] } });
      }
      if (step % 24 === 11) await write({ type: "sample-bookkeeping", detail: piece(text, Math.floor(largest / 40)) });
    }
    if (row < options.entries) await assistant([{ type: "text", text: `## Result ${prompt}\n\n${piece(text, 900)}\n\n- **Checked** the sample\n- Wrote \`sample.txt\`` }], "end_turn");
  }
  out.end();
  await once(out, "close");
  return { entries: row, bytes: written, pictures };
}
