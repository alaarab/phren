"""Offline checks for the model exam. No server or model required."""

import contextlib
import io
import json
import unittest
from unittest.mock import Mock, patch

import runner


CODE = {
    "id": "koob-01", "repo": "alaarab/koob", "path": "example.kb",
    "before": "old", "task": "edit", "inputs": ["x"], "tests": ["secret-test"],
    "commit": "secret-hash",
}
TOOLS = [{"type": "function", "function": {"name": "search"}}]
TOOL = {
    "id": "tool-01", "task": "find",
    "expected": {"name": "search", "arguments": {"page": 1, "query": "secret-answer"}},
}


def call(arguments, name="search"):
    return {"type": "function", "function": {"name": name, "arguments": arguments}}


class RunnerTests(unittest.TestCase):
    def test_whole_exam_through_a_fake_http_transport(self):
        rows, tools = runner.load_exam()
        requests = []

        def respond(request, timeout):
            self.assertEqual(timeout, 5)
            self.assertEqual(request.full_url, "https://example.invalid/v1/chat/completions")
            row = rows[len(requests)]
            body = json.loads(request.data)
            requests.append(body)
            self.assertEqual(body["model"], "fixture")
            self.assertEqual(len(body["messages"]), 1)
            prompt = body["messages"][0]["content"]
            self.assertIn(row["task"], prompt)
            if "repo" in row:
                self.assertEqual(set(body), {"model", "messages"})
                self.assertNotIn(row["reference"], prompt)
                self.assertNotIn(row["commit"], prompt)
                self.assertIn(row["before"], prompt)
            else:
                self.assertEqual(body["tools"], tools)
                self.assertEqual(body["tool_choice"], "required")
                self.assertIs(body["parallel_tool_calls"], False)
                self.assertNotIn("expected", body)
            reply = runner.stand_in(row)
            reply["usage"] = {"prompt_tokens": 7, "completion_tokens": 3}
            return io.BytesIO(json.dumps(reply).encode())

        output = io.StringIO()
        with patch("urllib.request.build_opener") as opener, contextlib.redirect_stdout(output):
            opener.return_value.open.side_effect = respond
            status = runner.run(rows, tools, "fixture", runner.endpoint("https://example.invalid/v1"),
                                5, "", require_tool=True)
        self.assertEqual(status, 0)
        self.assertEqual(len(requests), 80)
        self.assertIn("total solved=80/80 tokens=800 usage_missing=0", output.getvalue())

    def test_only_send_visible_fields_and_scope_context_to_koob(self):
        code = runner.request_body(CODE, TOOLS, "model", "cheat-sheet")
        self.assertNotIn("secret-", json.dumps(code))
        self.assertNotIn("tools", code)
        self.assertIn("old", code["messages"][0]["content"])
        self.assertIn("cheat-sheet", json.dumps(code))
        other = runner.request_body(dict(CODE, repo="alaarab/amper"), TOOLS, "model", "cheat-sheet")
        self.assertNotIn("cheat-sheet", json.dumps(other))
        tool = runner.request_body(TOOL, TOOLS, "model", "cheat-sheet")
        self.assertNotIn("secret-", json.dumps(tool))
        self.assertNotIn("cheat-sheet", json.dumps(tool))
        self.assertEqual(tool["tools"], TOOLS)

    def test_one_native_call_with_exact_typed_arguments(self):
        good = call('{"query": "secret-answer", "page": 1}')
        self.assertEqual(runner.mark(TOOL, {"tool_calls": [good]}), "pass")
        for reason, wrong in [
            ("invalid-call", []),
            ("invalid-call", [good, good]),
            ("invalid-call", [None]),
            ("invalid-call", [call(TOOL["expected"]["arguments"])]),
            ("invalid-call", [call("[]")]),
            ("invalid-json", [call("not JSON")]),
            ("invalid-json", [call('{"page":2,"page":1,"query":"secret-answer"}')]),
            ("invalid-json", [call('{"page":NaN}')]),
            ("wrong-name", [call(good["function"]["arguments"], "get")]),
            ("wrong-arguments", [call('{"page":true,"query":"secret-answer"}')]),
            ("wrong-arguments", [call('{"page":1,"query":"secret-answer","extra":null}')]),
        ]:
            with self.subTest(wrong=wrong):
                self.assertEqual(runner.mark(TOOL, {"tool_calls": wrong, "content": str(good)}), reason)

    def test_request_and_unreported_usage(self):
        opener = Mock()
        opener.open.return_value = io.BytesIO(b'{"choices":[{"message":{"content":"x"}}]}')
        with patch.dict("os.environ", MODEL_EXAM_API_KEY="dummy"):
            response = runner.post(opener, runner.endpoint("http://example.invalid/v1/"), {"model": "m"}, 5)
        request = opener.open.call_args.args[0]
        self.assertEqual(request.full_url, "http://example.invalid/v1/chat/completions")
        self.assertEqual(request.get_header("Authorization"), "Bearer dummy")
        self.assertEqual(json.loads(request.data), {"model": "m"})
        self.assertIsNone(runner.tokens(response))
        self.assertEqual(runner.tokens({"usage": {"prompt_tokens": 4, "completion_tokens": 2}}), 6)

    def test_errors_do_not_leak_or_shrink_the_denominator(self):
        output = io.StringIO()
        reply = runner.stand_in(TOOL)
        reply["usage"] = {"total_tokens": 9}
        with patch.object(runner, "post", side_effect=[TimeoutError("secret"), reply]), \
                contextlib.redirect_stdout(output):
            status = runner.run([CODE, TOOL], TOOLS, "model", "http://example.invalid", 5, "")
        self.assertEqual(status, 1)
        self.assertNotIn("secret", output.getvalue())
        self.assertIn("total solved=1/2", output.getvalue())
        self.assertIn("tokens=9", output.getvalue())
        self.assertIn("errors=1", output.getvalue())


if __name__ == "__main__":
    unittest.main()
