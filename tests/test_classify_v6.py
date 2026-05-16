"""Structural tests for the v6 classify prompt (topic-bearing URLs + REFERENCE / KNOWLEDGE).

These don't drive a real LLM — they pin the *shape* of the v6 prompt and
guard against accidental edits that would break Template substitution or
corrupt the eval dataset that v6 was built against.
"""

import json
from pathlib import Path
from string import Template

import pytest

PROMPT_PATH = Path(__file__).resolve().parent.parent / "prompts" / "classify_v6_with_nudge.txt"
DATASET_PATH = Path(__file__).resolve().parent.parent / "eval" / "dataset.jsonl"


@pytest.fixture(scope="module")
def prompt_text() -> str:
    return PROMPT_PATH.read_text()


# ---------------------------------------------------------------------------
# Template rendering — the rendered prompt must substitute every $ slot
# without raising. If a stray $foo sneaks in, .substitute() (strict) would
# raise KeyError; .safe_substitute() returns the raw token. We use
# safe_substitute() so the test mirrors how `app.model._render_prompt`
# actually calls Template, then assert no $-tokens leak through.
# ---------------------------------------------------------------------------


def test_v6_template_safe_substitutes_all_slots():
    template = Template(PROMPT_PATH.read_text())
    rendered = template.safe_substitute(
        goals="",
        url="",
        page_title="",
        personal_context="",
        user_name="",
        tone="",
    )
    for slot in ("$goals", "$url", "$page_title", "$user_name", "$tone"):
        assert slot not in rendered, f"unsubstituted slot {slot!r} in rendered v6"


def test_v6_required_placeholders_present_exactly_once(prompt_text: str):
    # The classifier splits on `$goals` (see _PROMPT_PREFIX_SENTINEL in
    # app/model.py); every other slot must also appear exactly once for
    # safe_substitute to land the data in a single place.
    for slot in ("$goals", "$url", "$page_title", "$user_name", "$tone"):
        assert prompt_text.count(slot) == 1, (
            f"{slot} should appear exactly once in v6, found {prompt_text.count(slot)}"
        )


def test_v6_carries_new_sections(prompt_text: str):
    # The whole reason v6 exists. If one of these is dropped, the v6
    # additions silently collapse back into v5 behaviour.
    assert "REFERENCE / KNOWLEDGE" in prompt_text
    assert "TOPIC-BEARING URL PATTERNS" in prompt_text
    assert "YOUTUBE SUBPATH EXCEPTIONS" in prompt_text


# ---------------------------------------------------------------------------
# Dataset integrity — every line in eval/dataset.jsonl must json.loads
# cleanly. A trailing comma, unterminated string, or stray newline-in-string
# would break the eval runner silently (it swallows per-record errors).
# ---------------------------------------------------------------------------


def test_eval_dataset_every_line_is_valid_json():
    with DATASET_PATH.open() as f:
        for line_no, line in enumerate(f, start=1):
            line = line.rstrip("\n")
            if not line:
                continue
            try:
                json.loads(line)
            except json.JSONDecodeError as exc:
                pytest.fail(f"eval/dataset.jsonl line {line_no} is not valid JSON: {exc}")
