#!/usr/bin/env node
// Run only against an already available llama-server. See docs/local-models.md.
import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";

class ProbeError extends Error {}

const count = value => Number.isSafeInteger(value) && value >= 0;

function reuse(usage, timings) {
  let total = usage?.prompt_tokens;
  let cached = usage?.prompt_tokens_details?.cached_tokens;
  if (!count(cached) && count(timings?.cache_n) && count(timings.prompt_n)) {
    cached = timings.cache_n;
    total = cached + timings.prompt_n;
  }
  if (!count(total) || !count(cached) || cached > total) cached = null;
  return {
    prompt_tokens: count(total) ? total : null,
    cached_tokens: cached,
    reuse_pct: cached !== null && total ? Math.round(1000 * cached / total) / 10 : null,
  };
}

// llama-server puts usage in an extra event after finish_reason. Keep reading.
export async function measure(url, request) {
  const headers = { "Content-Type": "application/json" };
  if (process.env.LOCAL_MODEL_KEY) headers.Authorization = "Bearer " + process.env.LOCAL_MODEL_KEY;
  const body = JSON.stringify(request);
  const start = performance.now();
  const response = await fetch(url, { headers, body, method: "POST", redirect: "error", signal: AbortSignal.timeout(300_000) });
  if (!response.ok) throw new ProbeError(`HTTP ${response.status}`);
  let buffer = "", answer = "", first, last, usage, timings, finish, done = false;
  for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
    buffer += chunk;
    const lines = buffer.split("\n");
    buffer = lines.pop();
    for (const line of lines) {
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trim();
      if (data === "[DONE]") { done = true; break; }
      const event = JSON.parse(data);
      if (event.error) throw new ProbeError("Server reported a stream error");
      usage = event.usage ?? usage;
      timings = event.timings ?? timings;
      const choice = event.choices?.[0];
      finish = choice?.finish_reason ?? finish;
      const text = choice?.delta?.content;
      if (typeof text !== "string" || !text) continue;
      answer += text;
      if (/<think>|<\/think>/.test(answer)) throw new ProbeError("Inline thinking. Use --reasoning-format deepseek");
      if (/[\p{L}\p{N}]/u.test(text)) {
        last = performance.now() - start;
        first ??= last;
      }
    }
    if (done) break;
  }
  if (!done || !finish) throw new ProbeError("Incomplete chat stream");
  if (first === undefined) throw new ProbeError("No visible words. Check reasoning mode and output limit");
  const words = answer.split(/\s+/).filter(word => /[\p{L}\p{N}]/u.test(word)).length;
  return {
    first_word_ms: Math.round(first), words,
    words_per_second: words > 1 && last > first ? +((words - 1) * 1000 / (last - first)).toFixed(2) : null,
    ...reuse(usage, timings), finish,
  };
}

export async function benchmark(base, model, report = console.log) {
  const url = new URL(base.replace(/\/+$/, "") + "/chat/completions");
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new ProbeError("Expected a plain API base URL");
  }
  const id = randomUUID();
  const notes = Array.from({ length: 256 }, (_, i) => `Note ${i}: A robin visits the orchard in early spring.`).join("\n");
  const request = (marker, suffix) => ({
    model, stream: true, stream_options: { include_usage: true }, max_tokens: 2048,
    messages: [
      { role: "system", content: `${marker} ${id}\nReference notebook:\n${notes}` },
      { role: "user", content: `Write 100 words in English about ${suffix}. Omit the note numbers.` },
    ],
  });
  for (const [trial, marker, suffix] of [
    ["initial", "A", "robins"], ["repeat", "A", "robins"],
    ["changed-tail", "A", "orchards"], ["changed-start", "B", "orchards"],
  ]) {
    report({ trial, ...await measure(url, request(marker, suffix)) });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , base, model] = process.argv;
  if (!base || !model) {
    console.error("Usage: node scripts/local-model-bench.mjs http://127.0.0.1:8080/v1 MODEL");
    process.exitCode = 1;
  } else {
    try { await benchmark(base, model, result => console.log(JSON.stringify(result))); }
    catch (error) {
      // Fetch and parser errors can include request headers or response text.
      console.error(error instanceof ProbeError ? error.message : error instanceof SyntaxError
        ? "Malformed SSE data" : "Request failed. Check the API base URL and server availability.");
      process.exitCode = 1;
    }
  }
}
