from unittest.mock import MagicMock, patch

import pytest

from app.constants import VALID_LABELS
from app.llm.base import LLMResponse
from app.model import FocusLensClassifier, LLMUnavailable, _extract_json, _normalize


# --- _extract_json ---

def test_extract_json_clean_object():
    assert _extract_json('{"a": 1}') == {"a": 1}


def test_extract_json_strips_leading_text():
    raw = 'Sure! Here is the JSON:\n{"a": 1}'
    assert _extract_json(raw) == {"a": 1}


def test_extract_json_strips_trailing_text():
    raw = '{"a": 1}\nHope this helps!'
    assert _extract_json(raw) == {"a": 1}


def test_extract_json_triple_backtick_json_fence():
    raw = '```json\n{"a": 1}\n```'
    assert _extract_json(raw) == {"a": 1}


def test_extract_json_triple_backtick_bare_fence():
    raw = '```\n{"a": 1}\n```'
    assert _extract_json(raw) == {"a": 1}


def test_extract_json_nested_object():
    raw = '{"outer": {"inner": "value"}}'
    assert _extract_json(raw) == {"outer": {"inner": "value"}}


def test_extract_json_no_object_raises():
    with pytest.raises(ValueError):
        _extract_json("no json here at all")


def test_extract_json_unclosed_object_raises():
    with pytest.raises(Exception):
        _extract_json('{"a": 1')


def test_extract_json_empty_string_raises():
    with pytest.raises(ValueError):
        _extract_json("")


def test_extract_json_only_whitespace_raises():
    with pytest.raises(ValueError):
        _extract_json("   \n\t  ")


# --- _normalize ---

def test_normalize_valid_productive():
    out = _normalize(
        {"classification": "PRODUCTIVE", "matched_goal": "X", "confidence": 0.9, "reason": "ok"}
    )
    assert out["classification"] == "PRODUCTIVE"
    assert out["matched_goal"] == "X"
    assert out["confidence"] == 0.9
    assert out["reason"] == "ok"
    assert out["prompt_version"] == "v1"


def test_normalize_case_insensitive_label():
    out = _normalize({"classification": "productive", "confidence": 0.5})
    assert out["classification"] == "PRODUCTIVE"


def test_normalize_invalid_label_falls_back_to_neutral():
    out = _normalize({"classification": "AWESOME", "confidence": 0.5})
    assert out["classification"] == "NEUTRAL"


def test_normalize_null_string_matched_goal_becomes_none():
    assert _normalize({"matched_goal": "null"})["matched_goal"] is None
    assert _normalize({"matched_goal": "None"})["matched_goal"] is None
    assert _normalize({"matched_goal": ""})["matched_goal"] is None


def test_normalize_confidence_clamps_high():
    assert _normalize({"confidence": 5.0})["confidence"] == 1.0


def test_normalize_confidence_clamps_low():
    assert _normalize({"confidence": -3.0})["confidence"] == 0.0


def test_normalize_confidence_non_numeric_becomes_zero():
    assert _normalize({"confidence": "high"})["confidence"] == 0.0


def test_normalize_missing_fields_all_defaults():
    out = _normalize({})
    assert out["classification"] == "NEUTRAL"
    assert out["matched_goal"] is None
    assert out["confidence"] == 0.0
    assert out["reason"] == ""


# --- classify happy + error paths ---

def _llm_resp(text: str, *, model: str = "test-model", usage: dict | None = None) -> LLMResponse:
    return LLMResponse(text=text, model=model, latency_ms=10.0, usage=usage)


@pytest.fixture
def loaded_classifier(tmp_path, monkeypatch):
    prompt = tmp_path / "p.txt"
    prompt.write_text("goals:$goals\nurl:$url\ntitle:$page_title")
    monkeypatch.setattr("app.model.settings.PROMPT_PATH", str(prompt))
    fake_llm = MagicMock()
    with patch("app.model.mlflow_logger.configure"), patch(
        "app.model.get_provider", return_value=fake_llm
    ):
        c = FocusLensClassifier()
        c.load()
    return c


def test_classify_happy_path(loaded_classifier):
    loaded_classifier.llm.generate.return_value = _llm_resp(
        '{"classification":"PRODUCTIVE","matched_goal":"G","confidence":0.8,"reason":"r"}'
    )
    with patch("app.model.mlflow_logger.log_classification") as log:
        result = loaded_classifier.classify("https://x.com", "title", ["G"])
    assert result["classification"] == "PRODUCTIVE"
    log.assert_called_once()


def test_classify_llm_generate_failure_propagates_as_unavailable(loaded_classifier):
    """LLM connectivity errors must raise LLMUnavailable so /predict can return
    503 instead of silently degrading to a NEUTRAL fallback."""
    loaded_classifier.llm.generate.side_effect = RuntimeError("ollama down")
    with patch("app.model.mlflow_logger.log_classification") as log:
        with pytest.raises(LLMUnavailable):
            loaded_classifier.classify("https://x.com", "title", ["G"])
    # No MLflow log when there's no result to record.
    log.assert_not_called()


def test_classify_garbage_response_returns_neutral(loaded_classifier):
    """LLM responded but the body wasn't parseable JSON — distinct from the
    LLM being unavailable. NEUTRAL fallback is the right response here."""
    loaded_classifier.llm.generate.return_value = _llm_resp("I don't know what to say.")
    with patch("app.model.mlflow_logger.log_classification"):
        result = loaded_classifier.classify("https://x.com", "title", ["G"])
    assert result["classification"] == "NEUTRAL"
    assert result["reason"].startswith("classifier_error:")


def test_classify_empty_goals(loaded_classifier):
    loaded_classifier.llm.generate.return_value = _llm_resp(
        '{"classification":"NEUTRAL","matched_goal":null,"confidence":0.1,"reason":"no goals"}'
    )
    with patch("app.model.mlflow_logger.log_classification"):
        result = loaded_classifier.classify("https://x.com", "title", [])
    assert result["classification"] in VALID_LABELS


def test_classify_before_load_raises(tmp_path):
    c = FocusLensClassifier()
    with pytest.raises(RuntimeError):
        c.classify("u", "t", ["g"])


def test_classify_mlflow_log_failure_does_not_break_inference(loaded_classifier):
    """W7 fix — MLflow failures are isolated; classification still succeeds."""
    loaded_classifier.llm.generate.return_value = _llm_resp(
        '{"classification":"PRODUCTIVE","matched_goal":"G","confidence":0.8,"reason":"r"}'
    )
    with patch(
        "app.model.mlflow_logger.log_classification", side_effect=Exception("mlflow down")
    ):
        result = loaded_classifier.classify("u", "t", ["g"])
    assert result["classification"] == "PRODUCTIVE"
    assert result["reason"] == "r"


# --- model + usage plumbing (this PR) ---


def test_call_llm_returns_four_tuple(loaded_classifier):
    usage = {"input_tokens": 800, "output_tokens": 120, "cached_input_tokens": 600}
    loaded_classifier.llm.generate.return_value = _llm_resp(
        '{"classification":"PRODUCTIVE","confidence":0.5}',
        model="gemini-2.5-flash-lite",
        usage=usage,
    )
    raw, latency_ms, model_used, usage_out = loaded_classifier._call_llm("any prompt")
    assert isinstance(raw, str)
    assert isinstance(latency_ms, float)
    assert model_used == "gemini-2.5-flash-lite"
    assert usage_out == usage


def test_classify_populates_model_used_and_usage(loaded_classifier):
    usage = {"input_tokens": 800, "output_tokens": 120, "cached_input_tokens": 600}
    loaded_classifier.llm.generate.return_value = _llm_resp(
        '{"classification":"PRODUCTIVE","matched_goal":"G","confidence":0.8,"reason":"r"}',
        model="gemini-2.5-flash-lite",
        usage=usage,
    )
    with patch("app.model.mlflow_logger.log_classification"):
        result = loaded_classifier.classify("https://x.com", "title", ["G"])
    assert result["model_used"] == "gemini-2.5-flash-lite"
    assert result["usage"] == usage


def test_classify_parse_failure_still_populates_model_used_and_usage(loaded_classifier):
    usage = {"input_tokens": 800, "output_tokens": 50, "cached_input_tokens": 0}
    loaded_classifier.llm.generate.return_value = _llm_resp(
        "no json at all",
        model="gemini-2.5-flash-lite",
        usage=usage,
    )
    with patch("app.model.mlflow_logger.log_classification"):
        result = loaded_classifier.classify("https://x.com", "title", ["G"])
    assert result["classification"] == "NEUTRAL"
    assert result["reason"].startswith("classifier_error:")
    assert result["model_used"] == "gemini-2.5-flash-lite"
    assert result["usage"] == usage
