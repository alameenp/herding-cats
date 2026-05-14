"""When the /predict request body includes ``recent_events``, the rendered
prompt must contain a "User history:" block built from them — no server-side
ChromaDB required."""

from datetime import datetime, timezone
from unittest.mock import MagicMock, patch

import pytest

from app.constants import Classification
from app.llm.base import LLMResponse
from app.model import FocusLensClassifier
from app.schemas import RecentEvent


def _llm_resp(text: str) -> LLMResponse:
    return LLMResponse(text=text, model="m", latency_ms=1.0)


@pytest.fixture
def loaded_classifier(tmp_path, monkeypatch):
    prompt = tmp_path / "p.txt"
    prompt.write_text(
        "context:\n$personal_context\n\ngoals:\n$goals\nurl:$url\ntitle:$page_title"
    )
    monkeypatch.setattr("app.model.settings.PROMPT_PATH", str(prompt))
    monkeypatch.setattr("app.model.settings.MEMORY_ENABLE", False)

    captured = {"prompts": []}

    class FakeLLM:
        def generate(self, prompt, *, temperature=0.2, max_tokens=None, json_mode=True, prompt_prefix=None):
            # Reconstruct the full rendered prompt so the test sees what
            # the model would actually see; the classifier strips the
            # static prefix from `prompt` when caching is in play.
            full = (prompt_prefix or "") + prompt
            captured["prompts"].append(full)
            return _llm_resp(
                '{"classification":"PRODUCTIVE","matched_goal":null,"confidence":0.7,"reason":"r"}'
            )

        def is_available(self):
            return True

    with patch("app.model.mlflow_logger.configure"), patch(
        "app.model.mlflow_logger.log_classification"
    ), patch("app.model.get_provider", return_value=FakeLLM()):
        c = FocusLensClassifier()
        c.load()
    return c, captured


def _re(url, classification, reasoning=None):
    return RecentEvent(
        url=url,
        page_title="t",
        classification=classification,
        reasoning=reasoning,
        timestamp=datetime.now(timezone.utc),
    )


def test_recent_events_render_into_prompt(loaded_classifier):
    classifier, captured = loaded_classifier
    events = [
        _re("https://twitter.com/feed", Classification.UNPRODUCTIVE, "off-task"),
        _re("https://arxiv.org/abs/2401.0001", Classification.PRODUCTIVE),
    ]
    result = classifier.classify(
        url="https://news.ycombinator.com",
        page_title="Hacker News",
        goals=["Finish ARIMA homework"],
        recent_events=events,
    )
    rendered = captured["prompts"][0]
    assert "User history:" in rendered
    assert "https://twitter.com/feed (UNPRODUCTIVE)" in rendered
    assert "off-task" in rendered
    assert "https://arxiv.org/abs/2401.0001 (PRODUCTIVE)" in rendered
    assert result["classification"] == "PRODUCTIVE"


def test_recent_events_take_priority_over_chromadb(loaded_classifier, monkeypatch):
    """Even when MEMORY_ENABLE=True, request-supplied events must win."""
    classifier, captured = loaded_classifier
    monkeypatch.setattr("app.model.settings.MEMORY_ENABLE", True)

    fake_store = MagicMock()
    fake_store.query.return_value = ["never asked"]  # would crash if called
    classifier.memory = fake_store

    events = [_re("https://twitter.com/feed", Classification.UNPRODUCTIVE)]
    classifier.classify(
        url="https://news.ycombinator.com",
        page_title="Hacker News",
        goals=["g"],
        recent_events=events,
    )
    assert "User history:" in captured["prompts"][0]
    fake_store.query.assert_not_called()
    fake_store.add.assert_not_called()  # client-side mode owns its own storage


def test_empty_recent_events_falls_through_to_no_memory(loaded_classifier):
    """An empty list (vs None) is treated the same as no memory."""
    classifier, captured = loaded_classifier
    classifier.classify(
        url="https://x.com",
        page_title="t",
        goals=["g"],
        recent_events=[],
    )
    assert "User history:" not in captured["prompts"][0]
