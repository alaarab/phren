# Qwen4 35B with OpenCode and Phren

Use the context actually available to one chat. The two example aliases are
`qwen4-small` (65,536 tokens on one device) and `qwen4` (262,144 on two).
Both use OpenAI-compatible chat completions. The model card's native window
does not tell you how much KV memory was allocated.

These observations use OpenCode 2.4.5 on Linux with a temporary home, a synthetic project,
and a recording HTTP server on loopback. Responses, token counts and errors were scripted.
No model was running. This tests request construction, history and tool handling.
It cannot tell us the model's tool accuracy, GPU throughput or real cache hit rate.

## What OpenCode sends

The existing provider uses `@ai-sdk/openai-compatible` with `tool_call: true`.
Its configured context/output limits are 65,536/16,384 and 262,144/32,768.
There is no Phren MCP entry in that provider setup. The Phren Hook reads OpenCode 2
conversation records. That does not register tools or inject a memory search on every prompt.

The recorded small-profile chat request was a streaming `POST /v1/chat/completions` with
`model`, `messages`, `tools`, `stream: true`, `stream_options.include_usage: true` and
`max_completion_tokens: 16384`. No sampling, cache or slot overrides were present.
A ten-byte user message produced 20,633 bytes of compact JSON, including 6,652 bytes of
system text and 13,666 bytes for 12 built-in tools. Byte counts vary with the workspace
and available skills. They are not token counts.

The large profile sent `model: "qwen4"`, `max_completion_tokens: 32768` and the same 12 tools.
For the small profile the model ID was `qwen4-small`. The context limit itself never appeared on the
wire. The first chat request contained a system message and the user's text. A tool continuation
added the assistant message, its calls and one result per ID, and resent the entire tool list.

### How many tools?

These are first-request sizes from the [replay below](#reproduce-without-a-model) with a fresh working
directory, the proposed 8,192-token cap and Phren 0.4.16 from source. Counts include 12 OpenCode
tools. The number of registered Phren tools depends on enabled modules.

| Phren in OpenCode | Native tools | Tool JSON bytes | Body bytes |
|---|---:|---:|---:|
| No MCP server | 12 | 13,666 | 20,570 |
| Core via Code Mode | 12 | 13,666 | 20,601 |
| Four direct memory tools | 16 | 19,941 | 26,845 |
| Direct core | 21 | 31,263 | 38,167 |
| Direct full | 80 | 72,403 | 79,307 |

Phren 0.4.17 defaults to [lean](api-reference.md#choosing-a-profile) for OpenCode.
Its four tools include `phren_admin` for discovery. The replay below pins `core`
and filters it to keep the original four direct tools, including `get_project_summary`.

Start with the four direct tools for a memory workflow. They cover search, detail, summary and
saving a finding. The example excludes issue work, revision, lifecycle and administration. The
administration schema alone took 6,513 bytes. Enable more when a task needs them. This is a
prompt-size tradeoff. There is no measured tool accuracy threshold for this model.

For the smallest stable prefix try [Code Mode](https://opencode.ai/docs/mcp-servers/) instead.
Set `codemode` to `true` and remove the example's five denial rules to expose the core catalog
through OpenCode's existing `execute` tool. The model must then discover tools and write code to
use them. Only the direct calls were exercised here.

## OpenCode settings to try

This example uses the [OpenCode 2 provider format](https://opencode.ai/docs/providers/) with a local endpoint.
Replace the example URL with your private endpoint. Use a separate configuration for this workflow.
The title and compaction settings affect every model using the configuration.

```json
{
  "providers": {
    "local": {
      "name": "Local",
      "package": "@opencode/ai/providers/openai-compatible",
      "settings": { "baseURL": "http://127.0.0.1:8080/v1" },
      "compatibility": {
        "reasoningField": "reasoning_content", "requireReasoning": false,
        "streamUsage": true, "maxTokensField": "max_tokens"
      },
      "models": {
        "qwen4-small": { "name": "Qwen4 35B small", "limit": { "context": 65536, "output": 8192 } },
        "qwen4": { "name": "Qwen4 35B", "limit": { "context": 262144, "output": 8192 } }
      }
    }
  },
  "agents": { "title": { "disabled": true } },
  "compaction": { "auto": true, "background": false },
  "mcp": {
    "servers": {
      "phren": {
        "type": "local", "command": ["phren", "mcp"],
        "environment": { "PHREN_MCP_PROFILE": "core" }, "codemode": false
      }
    }
  },
  "permissions": [
    { "action": "phren_phren_admin", "resource": "*", "effect": "deny" },
    { "action": "phren_revise_finding", "resource": "*", "effect": "deny" },
    { "action": "phren_list_issues", "resource": "*", "effect": "deny" },
    { "action": "phren_get_issue", "resource": "*", "effect": "deny" },
    { "action": "phren_session", "resource": "*", "effect": "deny" }
  ]
}
```

Select `local/qwen4-small` or `local/qwen4`. An 8,192-token reply cap fits inside the small
window's 16,000-token compaction margin with space for a tool result. It is an interactive starting
point. Raise it for long answers only with enough room for reasoning and the next request.
Keep [usage reporting and reasoning replay](https://opencode.ai/docs/models/) explicit.
The server [recognizes both output limit field names](https://github.com/ggml-org/llama.cpp/blob/b13726/tools/server/server-schema.cpp#L39-L42).
Foreground compaction avoids a background summary competing for the same slot.

## What changes the prefix

The [Qwen4 template](https://github.com/ggml-org/llama.cpp/blob/b13726/models/templates/Qwen4-35B-A3B.jinja)
renders effort and the ordered tool definitions **before** the system messages, then the conversation.
Compare that rendered order when diagnosing a miss. JSON request size or a changing HTTP header
cannot establish how many tokens matched.

1. Hold the alias, effort, tools, their order and schemas steady. A different tool list breaks reuse
   near the front. A title request has a different system prompt and no tools. It can displace the
   active prefix on a single slot. An untitled run issued a separate 2,118-byte title request.
   Disabling the title generator eliminated it in the probe.
2. OpenCode's system text includes the day, working directory, workspace root, environment and
   available skills. A different project, day or skill inventory can shorten reuse. Ordinary follow-ups
   resend history. An append can reuse the common prefix if the server still holds it.
3. Preserve structured thinking in history. Dropping it or changing how arguments are serialized
   changes the rendered conversation from that point. A summary replaces old history. Even if the tool
   prefix still matches, expect to process the new checkpoint.

### Why restarting can shorten the prefix

In the same tool loop, the direct schemas stayed byte-identical. On the first standalone
`opencode run --continue`, the same schema objects came back with keys in a different order.
For example, `phren_add_finding.parameters.$schema` moved from first to last. A recorder on Phren’s stdio
connection saw one `tools/list` result across three turns. That result put the key first.
The next continuation kept the new order.
This is a change at the OpenCode boundary. Avoid restarting the client for each message.
A persistent service was not tested. If using Code Mode, the probe saw no change in the native
tool definitions across these restarts.

The table compares **shared UTF-8 prefix bytes** in a Python Jinja rendering of the recorded
messages with the b13726 Qwen4 compatibility template. This used compact, insertion-ordered JSON
and decoded argument objects, omitting generation-mask markers. It measures potential reuse only.
[llama.cpp's JSON implementation](https://github.com/ggml-org/llama.cpp/blob/b13726/common/json.h#L21)
preserves insertion order. A different embedded template or serializer can give different results.

| Change to the four-tool example | Shared bytes |
|---|---:|
| First response appends three tool results | 27,103 of 27,103 |
| First standalone restart and next user message | 4,148 of 28,406 |
| Same messages with previous schema key order restored | 28,406 of 28,406 |
| Swap the first two tools on the last request | 250 of 28,632 |
| Change low effort to high on that request | 46 of 28,632 |

## Tool calls and the end of a window

The server parses Qwen's native `<tool_call>`, `<function=…>` and `<parameter=…>` form.
OpenCode consumes streamed OpenAI `delta.tool_calls` with an index, ID, function name and argument
fragments. The recorder exercised this boundary. The native model-to-JSON parser was not run.

In one response, three calls arrived with interleaved argument fragments and separate
`reasoning_content`. The first call fetched the synthetic project summary and the last read a file.
For the middle call, the stream ended after `{"path":`. OpenCode replayed `{}` for that ID and sent a `tool.input-json` error
asking for a corrected call. It did not execute the broken input. All three results retained
their IDs. Structured reasoning was present on the next request as a separate field.

Sending literal `<think>` and `<tool_call>` tags as ordinary content instead produced a visible
assistant message with no tool result. Do not execute such text. Keep server-side parsing and
separate reasoning enabled. A syntactically valid call can still fail schema validation.
For example, `phren_get_project_summary` requires `{"name":"demo"}`. Supplying `project` failed validation.

Phren's transcript adapters now include cache reads and writes in total input, and reasoning in total
output, with separate cached and reasoning counts. In the fixture, OpenCode reported 40 input
plus 4,000 cached and 8 visible plus 12 reasoning tokens. Chat totals are 4,040 and 20.
Phren omits structured reasoning text from the transcript. The 1.x plugin also keeps tool error strings and
textless context overflow diagnostics. Its event shapes were tested separately with fixtures.

### When 65,536 is the limit

OpenCode 2.4.5 [reserves room](https://github.com/anomalyco/opencode/blob/v2.4.5/packages/core/src/session/compaction.ts)
for compaction. With these limits the margin is the greater of 16,000 and 15% of context rounded down.
On 65,536 tokens this leaves 49,536 before automatic compaction. OpenCode adds the estimated
new text and outstanding tool results to the last measured usage. A prompt count of 49,000 plus
20 output tokens and a short follow-up stayed below the threshold. 49,515 plus 20 and that
follow-up crossed it. At 50,000 prompt tokens including 4,000 cache hits and 20 output tokens,
the next prompt triggered a summary request. OpenCode resumed with a `<conversation-checkpoint>` containing the summary and
latest user request. The recorder supplied usage counts. The model did not process 65,536 tokens.

For a hard limit, the recorder returned llama.cpp's [HTTP 400 overflow](https://github.com/ggml-org/llama.cpp/blob/b13726/tools/server/server-context.cpp#L4084-L4093)
at 65,536 on the third turn before any output. OpenCode made a smaller, tool-free summary request
then retried with the checkpoint and all 16 tools. A single oversized input may leave nothing useful
to compact. Split it or narrow the tool result. A streamed `finish_reason: "length"` was different.
OpenCode retained the partial response and automatically requested a smaller continuation.

## Reproduce without a model

From a built checkout on Linux with OpenCode 2.4.5 on PATH, run the cases separately.
The probe reads the JSON above, substitutes a loopback recorder and the built CLI, and uses
a temporary home, project and store with `opencode run --standalone`. It prints request summaries
and deletes the temporary data. It never needs a model URL or a key.

```sh
node scripts/local-model-probe.mjs tools
node scripts/local-model-probe.mjs resume
node scripts/local-model-probe.mjs near
node scripts/local-model-probe.mjs overflow
node scripts/local-model-probe.mjs length
node scripts/local-model-probe.mjs inline
```

Use `base`, `large`, `code`, `core` or `full` for the other profiles. Compare `toolChange` for
`resume` and `code`. The tool case expects success, an invalid call and success in ID order.
The near and overflow cases check for both a summary and a checkpoint.

## llama.cpp settings to try

The router uses `--models-preset` and `--models-max 1`. Keep that limit if only one model fits.
It counts **loaded models**. It says nothing about the number of simultaneous requests to that model.
Switching models can unload the one with the warm cache. Keep one alias selected while measuring.

These are proposed **per-model** options for [llama-server b13726](https://github.com/ggml-org/llama.cpp/blob/b13726/tools/server/README.md).
Only the router flags and build were verified. The per-model presets and quantization were outside
the inspection scope. Memory fit and actual speed still need a hardware run.
Keep the existing model, device and private network settings. Use the options below inside each existing
preset, with `ctx-size = 262144` for the larger profile. Avoid a global command-line context override,
which takes precedence over both presets.

```ini
ctx-size = 65536
parallel = 1
cache-prompt = true
cache-reuse = 0
batch-size = 2048
ubatch-size = 512
spec-type = none
jinja = true
reasoning-format = deepseek
reasoning-effort = low
temp = 1.0
top-p = 0.95
top-k = 20
min-p = 0
presence-penalty = 0
repeat-penalty = 1
```

- **Slots.** Start with one interactive conversation. Two slots with a split KV cache would give
  only 32,768 tokens each from 65,536. Unified KV can share the pool, subject to a per-slot cap and
  competing requests. After loading, check the selected entry's `context_length` in `GET /v1/models`.
  The pre-load estimate can be optimistic. Keep OpenCode at or below the loaded limit.
  Leave context shifting off so a full window is visible to the client.
- **Cache.** Prefix caching is on by default. `cache-reuse` controls a separate attempt to shift matching
  chunks, which requires KV shift support. Leave it at zero. Start with 32 checkpoints per slot and an 8,192-token minimum step (the defaults).
  On a hybrid model a rewind past the available [checkpoints](https://github.com/ggml-org/llama.cpp/blob/b13726/tools/server/server-context.cpp)
  can require a fresh prefill. The default 8,192 MiB `cache-ram` budget is host memory for saved prompts.
  Reduce it if RAM is tight. Zero disables that cache while a resident slot can still reuse its prefix.
- **Batch.** The defaults above allow 2,048 logical tokens per batch in physical microbatches of up to
  512. Try 256 for the latter if the larger context leaves little working memory. Compare initial
  first-word time and memory use at the same input length before raising either value.
- **Speculation.** Measure ordinary decoding first. Only with enough spare memory and a matching
  [Qwen4 MTP head](https://huggingface.co/ggml-org/Qwen4-35B-A3B-GGUF), compare the [three-token draft recipe](https://huggingface.co/blog/qwen4)
  using `--spec-type draft-mtp --spec-draft-n-max 3` with `--spec-draft-model PATH` for a separate head.
  Check acceptance and visible words per second on typical prompts. Faster decoding cannot restore
  a lost prompt cache. The model's built-in n-gram table is separate from draft decoding.
- **Thinking.** The [model card](https://huggingface.co/Qwen/Qwen4-35B-A3B) defaults to high effort
  and preserving prior reasoning. Try low for interactive work with the card's thinking sampler above.
  Keep the choice fixed through the conversation. `deepseek` separates reasoning from visible text.
  Avoid `medium`, which this model's template rejects. Check the [current server options](https://github.com/ggml-org/llama.cpp/tree/master/tools/server)
  again before carrying these settings to a different build.

## Measure an already running endpoint

With Node 22.19 or later, supply the private API base including `/v1` and the loaded alias.
For example, with a local endpoint or tunnel, run either command when the corresponding model is on.

```sh
node scripts/local-model-bench.mjs http://127.0.0.1:8080/v1 qwen4-small
node scripts/local-model-bench.mjs http://127.0.0.1:8080/v1 qwen4
```

This sends synthetic English prompts directly to chat completions. It does not start a model process,
read chat logs or include OpenCode startup, MCP or tool execution time. A router can load a model on demand.
If required, supply the key through `LOCAL_MODEL_KEY`. The script prints JSON lines without the response text.

Each run adds a fresh identifier to a notebook of 256 lines. Compare the initial request, an exact
repeat, a changed question at the tail and a changed first marker. The first request can still hit
the template prefix. Repeat several times without other traffic and compare medians by trial.
Change only one setting at a time. Compare both warm and initial latency.

- `first_word_ms` runs from sending the request to the first content fragment with a letter or number.
  Time spent thinking counts as waiting. Separate reasoning, role and tool deltas do not count as words.
- `words_per_second` measures whitespace-delimited words containing letters or digits, after the first
  word, over the interval from first to last visible word fragment. A single burst has no measurable rate.
  Check `finish` for truncation.
- `reuse_pct` is 100 times `usage.prompt_tokens_details.cached_tokens / usage.prompt_tokens`.
  The script reads through the final usage event, falling back to
  `timings.cache_n / (timings.cache_n + timings.prompt_n)`. Missing measurements are `null`.
  A warm repeat should usually reuse much more than a changed start. Check the counters even if latency falls.
