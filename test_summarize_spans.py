import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest


HELPER = Path(__file__).resolve().parent / "skills/optimize-harness/scripts/summarize_spans.py"


class SummarizeSpansTest(unittest.TestCase):
    def run_helper(self, text):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "spill.json"
            path.write_text(text, encoding="utf-8")
            return subprocess.run([sys.executable, "-I", str(HELPER), str(path)], capture_output=True, text=True)

    def summary(self, spans):
        result = self.run_helper(json.dumps({"trace": {"data": {"spans": spans}}}))
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stderr, "")
        self.assertNotIn("PRIVATE_TEXT", result.stdout)
        return json.loads(result.stdout)

    def test_overlapping_nested_and_disjoint_tools_and_partial_metrics(self):
        def tool(start, end):
            return {"name": "tool_call", "start_time_unix_nano": str(start), "end_time_unix_nano": end}

        metrics = self.summary([
            {"name": "session"},
            {"name": "llm_call", "attributes": {
                "pi.llm.latency_ms": "12.5", "gen_ai.usage.input_tokens": "30",
                "gen_ai.usage.output_tokens": 5, "gen_ai.usage.cache_read.input_tokens": "20",
                "gen_ai.usage.cache_creation.input_tokens": "0", "pi.prompt.text": "PRIVATE_TEXT",
            }},
            {"name": "llm_call", "attributes": {"gen_ai.usage.input_tokens": 10}},
            tool(1, 10), tool(2, 4), tool(8, 15), tool(20, 25), {"name": "tool_call"},
        ])
        self.assertEqual(metrics, {
            "span_count": 8, "model_spans": 2, "tool_spans": 5, "root_only": False,
            "tool_wall_time_ns": {"total": 19, "spans": 4},
            "model_latency_ms": {"total": 12.5, "spans": 1},
            "input_tokens": {"total": 40, "spans": 2},
            "output_tokens": {"total": 5, "spans": 1},
            "cache_read_tokens": {"total": 20, "spans": 1},
            "cache_write_tokens": {"total": 0, "spans": 1},
        })

    def test_root_only_has_no_measurements(self):
        metrics = self.summary([{"name": "session"}])
        self.assertTrue(metrics["root_only"])
        self.assertEqual(metrics["model_spans"], 0)
        self.assertEqual(metrics["tool_wall_time_ns"], {"total": None, "spans": 0})
        self.assertEqual(metrics["cache_write_tokens"], {"total": None, "spans": 0})
        self.assertFalse(self.summary([])["root_only"])

    def test_invalid_or_incomplete_projection_does_not_echo_input(self):
        for text in (
            "PRIVATE_TEXT",
            '{"trace":{"data":{"spans":[{"name":"session"},…PRIVATE_TEXT',
            '{"trace":{"data":{"spans":[{"name":"session"},null]}}}',
            '{"trace":{"data":{}}}',
        ):
            with self.subTest(text=text):
                result = self.run_helper(text)
                self.assertEqual(result.returncode, 1)
                self.assertEqual(result.stderr, "")
                self.assertEqual(json.loads(result.stdout), {"error": "invalid_or_incomplete_projection"})


if __name__ == "__main__":
    unittest.main()
