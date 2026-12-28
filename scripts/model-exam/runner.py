"""One attempt per task against an OpenAI-compatible Chat Completions endpoint."""

import argparse
import json
import os
import time
import urllib.request
from collections import defaultdict
from dataclasses import dataclass
from http.client import HTTPException
from pathlib import Path
from urllib.error import HTTPError
from urllib.parse import urlsplit

from grading import grade, reference

HERE = Path(__file__).resolve().parent
REPOS = ("alaarab/phren", "alaarab/amper", "alaarab/koob")


def load_exam():
    code = json.loads((HERE / "coding.json").read_text(encoding="utf-8"))
    tools = json.loads((HERE / "tools.json").read_text(encoding="utf-8"))
    rows = code + tools["tasks"]
    if (len(code) != 60 or len(tools["tasks"]) != 20 or len({r["id"] for r in rows}) != 80
            or any(r.get("repo") not in REPOS for r in code)
            or any("repo" in r for r in tools["tasks"])):
        raise ValueError("Expected 60 public coding tasks and 20 tool tasks with unique IDs")
    return rows, tools["tools"]


def group(row):
    return row["repo"].split("/")[1] if "repo" in row else "tools"


def request_body(row, tools, model, koob_context, require_tool=False):
    # Build the request from an allowlist. Never serialize a task record into a prompt.
    body = {"model": model}
    if group(row) == "tools":
        body["tools"] = tools
        if require_tool:
            body.update(tool_choice="required", parallel_tool_calls=False)
        prompt = ("Make exactly one native tool call. Include only requested arguments.\n\n"
                  + row["task"])
    else:
        context = f"Koob reference:\n{koob_context}\n\n" if koob_context and group(row) == "koob" else ""
        language = {"phren": "TypeScript", "amper": "Rust", "koob": "Koob"}[group(row)]
        prompt = (f"{context}{language} file: {row['path']}\nBefore:\n{row['before']}\n\n"
                  f"Available variables: {', '.join(row['inputs'])}\n"
                  f"{row['task']}\nFill ___ with one {language} expression. Use only the variables "
                  "in the task, literals, operators, indexing and standard methods. "
                  "Return only the missing expression without Markdown fences.")
    body["messages"] = [{"role": "user", "content": prompt}]
    return body


def stand_in(row):
    """Offline replay exercises grading. It is never a model score."""
    if group(row) == "tools":
        expected = row["expected"]
        function = {"name": expected["name"], "arguments": json.dumps(expected["arguments"])}
        message = {"tool_calls": [{"type": "function", "function": function}]}
    else:
        message = {"content": reference(row)}
    return {"choices": [{"message": message}], "usage": {"total_tokens": 0}}


def unique_keys(pairs):
    obj = dict(pairs)
    if len(obj) != len(pairs):
        raise ValueError("duplicate key")
    return obj


def mark(row, message):
    if group(row) != "tools":
        answer = message.get("content")
        solved = isinstance(answer, str) and not message.get("tool_calls") and grade(row, answer)
        return "pass" if solved else "fail"
    calls = message.get("tool_calls")
    if not isinstance(calls, list) or len(calls) != 1:
        return "invalid-call"
    call = calls[0]
    if not isinstance(call, dict) or call.get("type") != "function":
        return "invalid-call"
    fn = call.get("function")
    if (not isinstance(fn, dict) or not isinstance(fn.get("name"), str)
            or not fn["name"] or not isinstance(fn.get("arguments"), str)):
        return "invalid-call"
    try:
        args = json.loads(fn["arguments"], object_pairs_hook=unique_keys)
        # JSON distinguishes booleans from integers even where Python's == does not.
        canonical = json.dumps(args, sort_keys=True, allow_nan=False)
    except (ValueError, RecursionError):
        return "invalid-json"
    if not isinstance(args, dict):
        return "invalid-call"
    expected = row["expected"]
    if fn["name"] != expected["name"]:
        return "wrong-name"
    if canonical != json.dumps(expected["arguments"], sort_keys=True):
        return "wrong-arguments"
    return "pass"


def endpoint(url):
    try:
        parts = urlsplit(url)
        if (parts.scheme in ("http", "https") and parts.hostname and not parts.fragment
                and parts.username is None and parts.port != 0):
            path = parts.path.rstrip("/")
            if not path.endswith("/chat/completions"):
                path += "/chat/completions"
            return parts._replace(path=path).geturl()
    except ValueError:
        pass
    raise argparse.ArgumentTypeError("Use an HTTP(S) API base URL without credentials or fragment")


class NoRedirect(urllib.request.HTTPRedirectHandler):
    # Do not forward authorization or task content to another address.
    def redirect_request(self, *args):
        return None


def post(opener, url, body, timeout):
    headers = {"Content-Type": "application/json"}
    if key := os.environ.get("MODEL_EXAM_API_KEY"):
        headers["Authorization"] = f"Bearer {key}"
    request = urllib.request.Request(url, data=json.dumps(body).encode(), headers=headers)
    with opener.open(request, timeout=timeout) as response:
        return json.loads(response.read(2_000_000))


def tokens(response):
    usage = response.get("usage")
    if isinstance(usage, dict):
        total = usage.get("total_tokens")
        if type(total) is int and total >= 0:
            return total
        counts = [usage.get(key) for key in ("prompt_tokens", "completion_tokens")]
        if all(type(n) is int and n >= 0 for n in counts):
            return sum(counts)
    return None


@dataclass
class Stats:
    attempts: int = 0
    solved: int = 0
    tokens: int = 0
    missing: int = 0
    errors: int = 0
    seconds: float = 0

    def add(self, solved, count, error, seconds):
        self.attempts += 1
        self.solved += solved
        self.tokens += count or 0
        self.missing += count is None
        self.errors += bool(error)
        self.seconds += seconds

    def report(self, label):
        count = self.tokens if self.missing < self.attempts else "unknown"
        print(f"{label} solved={self.solved}/{self.attempts} tokens={count} "
              f"usage_missing={self.missing} seconds={self.seconds:.3f} errors={self.errors}")


def run(rows, tools, model, url, timeout, koob_context, require_tool=False):
    opener = urllib.request.build_opener(NoRedirect)
    groups = defaultdict(Stats)
    total = Stats()
    for row in rows:
        start = time.monotonic()
        body = request_body(row, tools, model, koob_context, require_tool)
        count, error = None, ""
        try:
            response = post(opener, url, body, timeout) if url else stand_in(row)
            if not isinstance(response, dict):
                raise ValueError
            count = tokens(response)
            message = response["choices"][0]["message"]
            if not isinstance(message, dict):
                raise ValueError
        except HTTPError as exc:
            error = f"http-{exc.code}"
        except (OSError, HTTPException, KeyError, IndexError, ValueError, TypeError, RecursionError):
            # URLs, exception messages, and provider response bodies may contain secrets.
            error = "request-or-response-error"
        else:
            result = mark(row, message)
        if error:
            result = error
        solved = result == "pass"
        elapsed = time.monotonic() - start
        groups[group(row)].add(solved, count, error, elapsed)
        total.add(solved, count, error, elapsed)
        print(f"{row['id']} {result} tokens={count if count is not None else 'unknown'} "
              f"seconds={elapsed:.3f}", flush=True)
    for label, stats in groups.items():
        stats.report(label)
    total.report("total")
    return int(bool(total.errors) or (not url and total.solved != total.attempts))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--stand-in", action="store_true", help="offline reference replay")
    mode.add_argument("--base-url", type=endpoint, help="API base including version, e.g. http://localhost:8000/v1")
    parser.add_argument("--model", help="model ID at the endpoint")
    parser.add_argument("--group", choices=["koob", "amper", "phren", "tools"])
    parser.add_argument("--require-tool", action="store_true",
                        help="request required tool choice and disable parallel calls on tool tasks")
    parser.add_argument("--timeout", type=int, default=120, help="socket timeout in seconds")
    parser.add_argument("--koob-context", type=Path, help="public UTF-8 cheat sheet for Koob tasks only")
    args = parser.parse_args()
    if args.base_url and not args.model:
        parser.error("--base-url requires --model")
    if args.timeout <= 0:
        parser.error("--timeout must be positive")
    rows, tools = load_exam()
    if args.group:
        rows = [r for r in rows if group(r) == args.group]
    context = args.koob_context.read_text(encoding="utf-8") if args.koob_context else ""
    if args.stand_in:
        print("Offline reference replay for grader checks only. No model used.")
    return run(rows, tools, args.model or "stand-in", args.base_url, args.timeout, context, args.require_tool)


if __name__ == "__main__":
    raise SystemExit(main())
