# Public code and tool exam

Use Python 3.10 or newer. The runner needs only the standard library and
the files in this directory. It never checks out a project, invokes a tool
or executes a model reply. Each request starts with an empty history.

## Check the harness offline

From the repository root, run

```sh
python3 -B scripts/model-exam/runner.py --stand-in
python3 -B -m unittest discover -s scripts/model-exam
```

The stand-in places the recorded expressions and calls in Chat Completions
responses. It should solve 80/80 with zero tokens. This checks the answer
key and the marking path. The tests also drive the HTTP request code with a
fake transport, try other correct solutions, and check wrong answers.
There is no server to start.

## Measure a model

Only the explicit endpoint mode sends requests. Set `BASE_URL` to the API
root including any version prefix, such as `http://127.0.0.1:8000/v1`, or
the full Chat Completions URL. Set `MODEL` to the served model ID. If the
server requires a bearer token, supply `MODEL_EXAM_API_KEY` in the environment.
Use a trusted endpoint and HTTPS for remote requests.

```sh
exam=scripts/model-exam
python3 -B "$exam/runner.py" --base-url "$BASE_URL" --model "$MODEL"
python3 -B "$exam/runner.py" --base-url "$BASE_URL" --model "$MODEL" \
  --group koob --koob-context "$exam/koob.md"
python3 -B "$exam/runner.py" --base-url "$BASE_URL" --model "$MODEL" \
  --group tools --require-tool
```

The default is one sequential attempt per item. Fix sampling and reasoning
limits on the server and record its configuration with the exam commit.
The second run adds only the supplied public text to Koob prompts. The third
requests `tool_choice=required` and disables parallel calls. Check whether
the server actually enforces the schema. Use `--group phren`, `amper`,
`koob` or `tools` for a single section.

Compare the same IDs between runs. Totals count solved items, reported
input plus output tokens, missing usage reports, wall seconds including
marking, and errors. If usage is missing on some calls, the token sum is
partial. Errors stay in the denominator and cause a nonzero exit. An ordinary
wrong answer on an endpoint does not. Inspect the error count before
interpreting any difference.

## What a point means

- **Code** covers 20 TypeScript expressions in phren, 20 Rust expressions
  in Amper and 20 Koob expressions in Koob. Each item asks for the missing
  part of one added line. The before state is a verbatim parent excerpt,
  or `(new file)` if there was no file. The prompt includes the changed
  line with the answer blanked. Every hidden vector must pass. The last
  element of a vector is the expected result and earlier elements bind
  to `inputs` in order. A mutating expression also has expected state.
- **Tools** covers 20 synthetic requests over a shared set of 17 schemas
  adapted from phren's public code, graph, issue and summary tools. Project
  is required, deprecated aliases and repository overrides are omitted.
  A point requires one native call with the correct name and exactly the
  requested JSON arguments. Object key order is immaterial. Distinguish
  invalid calls and invalid JSON from wrong names and wrong arguments.

The grader parses a small expression subset with literals, arithmetic,
comparisons, short-circuit operators, field and index access, conditionals
and selected built-ins. It limits answers to 1,024 characters and 128 tokens.
It models the operations exercised by these vectors, including Koob byte
slices. It does not compile programs or check every language rule. A valid
alternative outside this subset can fail and an ill-typed expression can
pass. Treat this as a small diagnostic for local edits. It cannot establish
whole-project correctness or competence on multi-step work.

## Provenance and contamination

The tests and reference fields are public for review but withheld from
model requests. Keep this directory, linked changes and near duplicates
out of tuning and retrieval. Public pretraining exposure is unknown.
Related edits share commits, particularly Koob examples. Split future
data by change family and confirm improvements on fresh work.

With complete public histories available locally, Git can check each parent,
excerpt, exact added line and ancestry against the frozen public revisions.
This reads Git objects only. It needs Git with `--no-lazy-fetch` support.

```sh
python3 -B scripts/model-exam/verify_history.py \
  --phren "$PHREN_REPO" --amper "$AMPER_REPO" --koob "$KOOB_REPO"
```

Sources are [phren](https://github.com/alaarab/phren/tree/92d4569324f287bcb7a4ed793c1b21cd66d26033),
[Amper](https://github.com/alaarab/amper/tree/76f727ce48e6330c2f14248e60477be3dee301c1)
and [Koob](https://github.com/alaarab/koob/tree/3d01d111f74780fa7a6c881adfc472da7dd12769).
The excerpts use the [MIT license](../../LICENSE). Amper excerpts are
Copyright (c) 2026 The Amper Authors. Koob excerpts are Copyright (c) 2026
The Koob Authors.
