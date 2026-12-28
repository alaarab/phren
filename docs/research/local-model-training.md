# Would it pay to tune Qwen4 for our code?

27 December 2026

**Koob is the strongest candidate if the same errors keep recurring.**
Its familiar syntax can hide different rules for mutation, division and
strings. The [exam](../../scripts/model-exam/README.md) covers 60 single
expressions from 42 public commits and 20 synthetic tool requests. The
offline stand-in replayed the answer key and passed 80/80 with zero model
tokens. Qwen4's score and prior exposure to public Koob code are unknown.
The grader checks behavior on examples and cannot measure whether a whole
program compiles. Twelve Koob items share one examples commit, so the
score may overstate how well a technique generalizes.

## What could improve?

| Failure | Cheapest experiment | What training might add |
| --- | --- | --- |
| Extra prose or malformed calls | Request one native call, check Qwen4's template and parser, then try grammar-constrained decoding. | More consistent formatting on servers without constraints. |
| Wrong tool or arguments | Give contrasting examples and retrieve the current schema. | Practice distinguishing similar requests and selecting values. |
| JavaScript assumptions in Koob | Include a [cheat sheet](../../scripts/model-exam/koob.md). For example, changing a caller's value requires a `ref` parameter. | Common idioms with less repeated context. |
| Missing project facts | Retrieve a declaration and usage from the task's **before** revision. | Familiar edit patterns. Expect little help with new APIs, novel logic bugs or long debugging tasks. |

With a compatible [vLLM tool parser](https://docs.vllm.ai/en/latest/features/tool_calling/),
try `--group tools --require-tool`. Grammar constraints can force a call
while leaving the choice of tool open. Check whether the parser enforces
argument schemas too. Even valid JSON can name the wrong project. Count
`invalid-call` and `invalid-json` separately from `wrong-name` and
`wrong-arguments`. [Gorilla](https://arxiv.org/abs/2305.15334) found that
retrieval helped a tuned model handle API changes.

In a [study of unfamiliar languages](https://arxiv.org/pdf/2606.16827#page=8),
Qwen 2.5 Coder 32B passed 17.8% of MoonBit MBPP tasks unaided and 37.4%
after LoRA on about 500,000 tokens. A [fixed manual](https://arxiv.org/pdf/2606.16827#page=11)
reached 39.4%, but its authors selected topics using the benchmark.
Our sheet draws on the language guide and should stay fixed during evaluation.

## Two 32 GB AMD cards

[Qwen4-35B-A3B](https://huggingface.co/Qwen/Qwen4-35B-A3B) activates
roughly 3B parameters per token. It still needs access to all 256 routed
experts per layer. The 35B name also leaves out about 20B n-gram embeddings
and a 2B multi-token predictor. The [weight index](https://huggingface.co/Qwen/Qwen4-35B-A3B/blob/main/model.safetensors.index.json)
totals 113.65 GB. Figures below use decimal GB.

| Method | Memory before activations and temporary buffers | Feasibility |
| --- | --- | --- |
| Full mixed-precision Adam | [16 bytes per parameter](https://arxiv.org/pdf/1910.02054#page=7) for weights, gradients, master weights and two moments. About 560 GB for the core alone, roughly 910 GB in full. | Even with perfect sharding, hundreds of GB must spill to host memory or disk. |
| [LoRA](https://arxiv.org/abs/2106.09685) with frozen BF16 weights | Even the core takes about 70 GB. Training only low-rank updates saves gradient and optimizer memory. | Needs substantial offload even before the adapters. |
| [QLoRA](https://arxiv.org/abs/2305.14314) | [One Qwen4 build](https://unsloth.ai/docs/models/qwen4/train.md) takes 45.4 GB with NF4 experts, FP8 n-gram embeddings and the rest BF16. | An ideal split costs 22.7 GB per card. Ordinary data parallelism replicates the model. Try compatible [sharding](https://huggingface.co/docs/bitsandbytes/main/en/fsdp_qlora) or move the 20.5 GB table to host RAM. |

That ideal split leaves roughly 9 GB per card for adapters, their gradients
and optimizer state, activations and temporary buffers. A 10-million-parameter
adapter would add about 160 MB at 16 bytes per trainable parameter. Actual
adapter size depends on which projections get updates. [Unsloth supports
FSDP2](https://unsloth.ai/docs/basics/multi-gpu-training-with-unsloth)
but gathering layers across cards and loading weights from host memory
can dominate step time. Its [Qwen4 tests](https://unsloth.ai/docs/models/qwen4/train.md)
report a 44 GB peak for four-bit GGUF with expert adapters on a 96 GB
NVIDIA card, and an 8 GB GPU plus 32 GB host RAM option for attention
adapters with offload. These are different configurations.

The exact card models matter. [ROCm 10.2](https://rocm.docs.amd.com/en/docs-10.2.0/about/release-notes.html)
lists the Radeon AI PRO R9700 (`gfx1201`) and PRO W7800 (`gfx1100`).
[bitsandbytes](https://huggingface.co/docs/bitsandbytes/main/en/installation#amd-rocm)
lists Linux wheels for both targets on ROCm 10.0.0. Check the exact device,
kernel, ROCm and PyTorch combination before choosing a wheel.
[Unsloth tested](https://unsloth.ai/docs/get-started/fine-tuning-llms-guide/gguf-training.md#gpu-compatibility)
20 short Qwen4 LoRA steps on one R9700 with a low-precision `UD-IQ1_S` GGUF.
[AMD flags possible resets](https://rocm.docs.amd.com/projects/ai-ecosystem/en/latest/frameworks/pytorch/install.html)
during some Unsloth and LLaMA-Factory runs. A dual-card four-bit run remains
unverified. No GPU was used for this assessment.

## What a pilot would cost

Aim for 400 distinct examples for **one** recurring failure. This is a
pilot budget, with corpus availability still to check.
For Koob, pair an instruction and earlier code with a tested edit. For tool
selection, pair a request with a validated call. Use only public phren,
amper and koob history. Exclude the exam, related changes and near duplicates
from training and retrieval. Reserve separate changes for validation.
At two minutes per example, review alone takes 13.3 hours. At five minutes
saved per extra correct answer, it takes 160 such answers to repay review.
A ten-point improvement over the best cheap alternative would need about
1,600 similar requests to reach even that threshold.

Start with [rank 16 attention and DeltaNet adapters](https://unsloth.ai/docs/models/qwen4/train.md),
frozen experts, activation checkpointing, batch one and 1,024-token sequences.
Check gradients and checkpoint reload. Measure peak memory per card and
throughput over 20 warm steps. Two passes at 640 tokens per example
process 512,000 tokens. At an assumed 20–100 training tokens/s across the
pair, that takes **1.4–7.1 hours** plus setup and evaluation. Recalculate
with the measured rate. Stop if the stack is unstable.

## Recommendation and first experiment

**Defer training and measure the Koob sheet first.** With a ready local
endpoint, run the full exam once, then repeat only `--group koob` with
`--koob-context scripts/model-exam/koob.md`. Fix the model revision,
quantization, reasoning budget and sampling settings. Compare wins and losses
by task ID, tokens and elapsed time. One case moves a
20-task score by five points. Only consider a pilot for recurring errors
that survive context, and confirm any gain on new changes before counting
savings. **Budget two hours** assuming one hour for 100 requests at 36
seconds each and one hour for review.
