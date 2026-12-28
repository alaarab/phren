import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { benchmark, measure } from "./local-model-bench.mjs";

async function fixture(t, respond) {
  const previous = process.env.LOCAL_MODEL_KEY;
  delete process.env.LOCAL_MODEL_KEY;
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    assert.equal(req.url, "/v1/chat/completions");
    assert.equal(req.headers.authorization, undefined);
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    await respond(JSON.parse(body), res);
    res.end();
  });
  t.after(() => {
    server.close();
    if (previous !== undefined) process.env.LOCAL_MODEL_KEY = previous;
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return `http://127.0.0.1:${server.address().port}/v1`;
}

test("measures visible words and reads cache usage after finish across SSE chunks", async t => {
  const requests = [], results = [];
  const base = await fixture(t, async (body, res) => {
    requests.push(body);
    res.write(': ping\r\n\r\ndata: {"choices":[{"delta":{"reasoning_content":"ignore me"}}]}\n\n');
    await delay(15);
    res.write('data: {"choices":[{"delta":{"content":"  Hel');
    await delay(5);
    res.write('lo"}}]}\r\n\r\n');
    await delay(10);
    res.write('data: {"choices":[{"delta":{"content":" world again."},"finish_reason":"stop"}]}\n\n');
    const stats = [
      { usage: { prompt_tokens: 100, prompt_tokens_details: { cached_tokens: 0 } } },
      { usage: { prompt_tokens: 100, prompt_tokens_details: { cached_tokens: 99 } } },
      { timings: { cache_n: 90, prompt_n: 10 } },
      { usage: { prompt_tokens: 100 } },
    ][requests.length - 1];
    res.write(`data: ${JSON.stringify({ choices: [], ...stats })}\n\ndata: [DONE]\n\n`);
  });
  await benchmark(base + "/", "example", row => results.push(row));
  assert.deepEqual(requests[0], requests[1]);
  assert.equal(requests[0].stream_options.include_usage, true);
  assert.deepEqual(requests[1].messages[0], requests[2].messages[0]);
  assert.notDeepEqual(requests[1].messages[1], requests[2].messages[1]);
  assert.notDeepEqual(requests[2].messages[0], requests[3].messages[0]);
  assert.deepEqual(requests[2].messages[1], requests[3].messages[1]);
  assert.deepEqual(results.map(row => row.reuse_pct), [0, 99, 90, null]);
  for (const row of results) {
    assert.equal(row.prompt_tokens, 100);
    assert.equal(row.words, 3);
    assert.ok(row.first_word_ms >= 10);
    assert.ok(row.words_per_second > 0);
  }
});

test("refuses to time inline thinking or a truncated stream as a reply", async t => {
  const base = await fixture(t, (body, res) => {
    res.write(`data: {"choices":[{"delta":{"content":"${body.text}"}}]}\n\n`);
  });
  await assert.rejects(measure(base + "/chat/completions", { text: "<think>abc" }), /Inline thinking/);
  await assert.rejects(measure(base + "/chat/completions", { text: "abc" }), /Incomplete/);
});
