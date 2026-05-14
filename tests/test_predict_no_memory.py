"""With MEMORY_ENABLE=False and no recent_events, classification works and
$personal_context renders empty in the prompt — proves the no-memory mode."""

from unittest.mock import patch

import pytest

from app.llm.base import LLMResponse
from app.model import FocusLensClassifier


def _llm_resp(text: str) -> LLMResponse:
    return LLMResponse(text=text, model="m", latency_ms=1.0)


@pytest.fixture
def loaded_classifier(tmp_path, monkeypatch):
    prompt = tmp_path / "p.txt"
    prompt.write_text(
        "[start]$personal_context[/start]\n\ngoals:\n$goals\nurl:$url\ntitle:$page_title"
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
                '{"classification":"NEUTRAL","matched_goal":null,"confidence":0.5,"reason":"r"}'
            )

        def is_available(self):
            return True

    with patch("app.model.mlflow_logger.configure"), patch(
        "app.model.mlflow_logger.log_classification"
    ), patch("app.model.get_provider", return_value=FakeLLM()):
        c = FocusLensClassifier()
        c.load()
    return c, captured


def test_classify_succeeds_with_no_memory(loaded_classifier):
    classifier, captured = loaded_classifier
    assert classifier.memory is None

    result = classifier.classify(
        url="https://x.com",
        page_title="t",
        goals=["g"],
    )
    assert result["classification"] == "NEUTRAL"
    # $personal_context substitutes to empty string between the [start] and
    # [/start] markers — no "User history:" block appears.
    rendered = captured["prompts"][0]
    assert "[start][/start]" in rendered
    assert "User history:" not in rendered
