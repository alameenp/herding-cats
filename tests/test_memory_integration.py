"""Integration test: classifier with memory enabled records and retrieves
classifications across calls. Marked `integration` because it spins up a real
ChromaDB persistent client (still local — no network needed)."""

from unittest.mock import patch

import pytest

from app.llm.base import LLMResponse
from app.model import FocusLensClassifier

pytestmark = pytest.mark.integration


def _llm_resp(text: str) -> LLMResponse:
    return LLMResponse(text=text, model="test-model", latency_ms=10.0)


@pytest.fixture
def memory_classifier(tmp_path, monkeypatch):
    prompt = tmp_path / "p.txt"
    prompt.write_text(
        "context:\n$personal_context\n\ngoals:\n$goals\nurl:$url\ntitle:$page_title"
    )
    monkeypatch.setattr("app.model.settings.PROMPT_PATH", str(prompt))
    monkeypatch.setattr("app.model.settings.MEMORY_ENABLE", True)
    monkeypatch.setattr("app.model.settings.MEMORY_DB_PATH", str(tmp_path / "chroma"))
    # ChromaMemoryStore reads MEMORY_DB_PATH from app.config.settings directly
    monkeypatch.setattr("app.memory.store.settings.MEMORY_DB_PATH", str(tmp_path / "chroma"))

    captured: dict = {"prompts": []}

    class FakeLLM:
        def generate(self, prompt, *, temperature=0.2, max_tokens=None, json_mode=True):
            captured["prompts"].append(prompt)
            return _llm_resp(
                '{"classification":"UNPRODUCTIVE","matched_goal":null,"confidence":0.7,"reason":"r"}'
            )

        def is_available(self):
            return True

    with patch("app.model.mlflow_logger.configure"), patch(
        "app.model.mlflow_logger.log_classification"
    ), patch("app.model.get_provider", return_value=FakeLLM()):
        c = FocusLensClassifier()
        c.load()
    return c, captured


def test_memory_records_and_retrieves_across_calls(memory_classifier):
    classifier, captured = memory_classifier
    classifier.classify(
        url="https://twitter.com/feed",
        page_title="Home / Twitter",
        goals=["Finish ARIMA homework"],
    )
    classifier.classify(
        url="https://twitter.com/feed",
        page_title="Home / Twitter",
        goals=["Finish ARIMA homework"],
    )
    # The second prompt should mention the prior classification under
    # "User history:" because the first call was added to the store.
    assert "User history:" in captured["prompts"][1]
    assert "twitter.com" in captured["prompts"][1]
