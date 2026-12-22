#!/usr/bin/env python3
"""Summarize a projected MLflow get_trace result without printing trace content."""

import argparse
import json
import math
from pathlib import Path
import re


TOKEN_FIELDS = {
    "input_tokens": "gen_ai.usage.input_tokens",
    "output_tokens": "gen_ai.usage.output_tokens",
    "cache_read_tokens": "gen_ai.usage.cache_read.input_tokens",
    "cache_write_tokens": "gen_ai.usage.cache_creation.input_tokens",
}


def unsigned_int(value):
    if type(value) is int and value >= 0:
        return value
    if isinstance(value, str) and re.fullmatch(r"[0-9]+", value):
        return int(value)
    return None


def latency(value):
    if type(value) not in (int, float, str):
        return None
    try:
        value = float(value)
    except (ValueError, OverflowError):
        return None
    return value if math.isfinite(value) and value >= 0 else None


def measurement(values):
    return {"total": sum(values) if values else None, "spans": len(values)}


def summarize(result):
    spans = result["trace"]["data"]["spans"]
    if not isinstance(spans, list) or any(
        not isinstance(span, dict) or not span.get("name") or not isinstance(span["name"], str)
        for span in spans
    ):
        raise ValueError("invalid spans")

    models = [span.get("attributes", {}) for span in spans if span["name"] == "llm_call"]
    tools = [span for span in spans if span["name"] == "tool_call"]
    intervals = []
    for span in tools:
        start = unsigned_int(span.get("start_time_unix_nano"))
        end = unsigned_int(span.get("end_time_unix_nano"))
        if start is not None and end is not None and end >= start:
            intervals.append((start, end))
    elapsed = last = 0
    for start, end in sorted(intervals):
        elapsed += max(0, end - max(start, last))
        last = max(last, end)

    return {
        "span_count": len(spans),
        "model_spans": len(models),
        "tool_spans": len(tools),
        "root_only": len(spans) == 1 and spans[0]["name"] == "session",
        "model_latency_ms": measurement([
            value for attrs in models if (value := latency(attrs.get("pi.llm.latency_ms"))) is not None
        ]),
        "tool_wall_time_ns": {"total": elapsed if intervals else None, "spans": len(intervals)},
        **{
            name: measurement([
                value for attrs in models if (value := unsigned_int(attrs.get(key))) is not None
            ])
            for name, key in TOKEN_FIELDS.items()
        },
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("spill_file", type=Path)
    args = parser.parse_args()
    try:
        text = args.spill_file.read_text(encoding="utf-8")
        print(json.dumps(summarize(json.loads(text)), allow_nan=False, separators=(",", ":")))
    except OSError:
        print('{"error":"unreadable_input"}')
        return 1
    except (AttributeError, KeyError, RecursionError, TypeError, ValueError):
        print('{"error":"invalid_or_incomplete_projection"}')
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
