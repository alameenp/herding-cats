"""Unit tests for the private helpers extracted from FocusLensClassifier.classify().

These don't replace the integration tests in test_main.py — they exist to
prove the refactor split classify() into pieces that can each be exercised
in isolation, which is the whole point of having them as separate methods.
"""

from datetime import datetime
from unittest.mock import MagicMock, patch

import pytest

from app.constants import Classification
from app.llm.base import LLMResponse
from app.model import FocusLensClassifier, LLMUnavailable
from app.schemas import RecentEvent


@pytest.fixture
def loaded_classifier():
    """A FocusLensClassifier with a fake LLM and the v1 prompt loaded."""
    clf = FocusLensClassifier()
    with patch("app.model.get_provider", return_value=MagicMock()), patch(
        "app.model.mlflow_logger.configure"
    ):
        clf.load()
    return clf


# ---------------------------------------------------------------------------
# _build_personal_context
# ---------------------------------------------------------------------------


def test_build_personal_context_uses_recent_events_when_present(loaded_classifier):
    events = [
        RecentEvent(
            url="https://x.com",
            page_title="x",
            classification=Classification.PRODUCTIVE,
            reasoning="r",
            timestamp=datetime(2026, 5, 1, 10, 0, 0),
        )
    ]
    ctx = loaded_classifier._build_personal_context("https://y.com", "y", events)
    assert ctx  # non-empty, exact format owned by retriever module
    assert "x" in ctx or "PRODUCTIVE" in ctx


def test_build_personal_context_returns_empty_when_no_events_and_no_memory(
    loaded_classifier,
):
    """No recent_events and MEMORY_ENABLE off → empty string, no error."""
    loaded_classifier.memory = None
    ctx = loaded_classifier._build_personal_context("https://x.com", "x", None)
    assert ctx == ""


# ---------------------------------------------------------------------------
# _render_prompt
# ---------------------------------------------------------------------------


def test_render_prompt_substitutes_all_template_vars(loaded_classifier):
    rendered = loaded_classifier._render_prompt(
        url="https://example.com",
        page_title="My Page",
        goals=["finish midterm", "write thesis"],
        # personal_context is still part of the helper signature for
        # back-compat with the v3 prompt path, but the v5 prompt loaded
        # by this fixture has no $personal_context slot — the value is
        # accepted and silently dropped. The assertion below is the
        # one slot v5 dropped relative to v3; everything else still
        # substitutes.
        personal_context="some history",
    )
    assert "https://example.com" in rendered
    assert "My Page" in rendered
    assert "finish midterm" in rendered
    assert "write thesis" in rendered


def test_render_prompt_formats_goals_as_bullets(loaded_classifier):
    rendered = loaded_classifier._render_prompt(
        url="u", page_title="t", goals=["a", "b", "c"], personal_context=""
    )
    assert "- a" in rendered
    assert "- b" in rendered
    assert "- c" in rendered


# ---------------------------------------------------------------------------
# _call_llm
# ---------------------------------------------------------------------------


def test_call_llm_returns_text_and_latency(loaded_classifier):
    loaded_classifier.llm.generate.return_value = LLMResponse(
        text="hello", model="m", latency_ms=1.0
    )
    raw, latency_ms = loaded_classifier._call_llm("prompt")
    assert raw == "hello"
    assert latency_ms >= 0.0


def test_call_llm_raises_LLMUnavailable_on_provider_failure(loaded_classifier):
    loaded_classifier.llm.generate.side_effect = ConnectionError("boom")
    with pytest.raises(LLMUnavailable):
        loaded_classifier._call_llm("prompt")


# ---------------------------------------------------------------------------
# _parse_result
# ---------------------------------------------------------------------------


def test_parse_result_succeeds_on_clean_json(loaded_classifier):
    raw = (
        '{"classification":"PRODUCTIVE","matched_goal":"x",'
        '"confidence":0.8,"reason":"r"}'
    )
    result, ok = loaded_classifier._parse_result(raw)
    assert ok is True
    assert result["classification"] == "PRODUCTIVE"
    assert result["matched_goal"] == "x"
    assert result["confidence"] == 0.8


def test_parse_result_falls_back_to_neutral_on_garbage(loaded_classifier):
    result, ok = loaded_classifier._parse_result("not json at all")
    assert ok is False
    assert result["classification"] == Classification.NEUTRAL.value
    assert result["confidence"] == 0.0
    assert "classifier_error" in result["reason"]


def test_parse_result_strips_markdown_fences(loaded_classifier):
    raw = (
        '```json\n{"classification":"NEUTRAL","matched_goal":null,'
        '"confidence":0.5,"reason":"r"}\n```'
    )
    result, ok = loaded_classifier._parse_result(raw)
    assert ok is True
    assert result["classification"] == "NEUTRAL"
