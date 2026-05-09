"""Wiring tests for the LLM-derived `is_essential` flag.

Layer 1 (the extension's static essential-domains filter) lives entirely
client-side and is covered by extension/tests/essential-domains.test.js.
This file covers Layer 2 — the backend's parse-time wiring of the
`is_essential` boolean from the LLM response into the PredictResponse,
and the derived `essentiality_source` tag.
"""

from unittest.mock import MagicMock, patch

import pytest
from fastapi.testclient import TestClient

from app.llm.base import LLMResponse
from app.main import app
from app.model import classifier


def _llm_returning(text: str):
    fake = MagicMock()
    fake.generate.return_value = LLMResponse(text=text, model="m", latency_ms=1.0)
    fake.is_available.return_value = True
    return fake


def setup_module():
    """Load the classifier once before any tests run, with a placeholder
    provider — individual tests swap the .llm attribute with their own
    fake response."""
    with patch("app.model.get_provider", return_value=MagicMock()), patch(
        "app.model.mlflow_logger.configure"
    ):
        classifier.load()


@pytest.fixture
def predict_client():
    """TestClient with the LLM patchable per-test."""
    p2 = patch.object(classifier, "check_llm", return_value=True)
    p3 = patch("app.model.mlflow_logger.log_classification")
    p2.start()
    p3.start()
    try:
        yield TestClient(app)
    finally:
        p2.stop()
        p3.stop()


def _post_predict(client, **kwargs):
    body = {
        "url": kwargs.get("url", "https://example.com/article"),
        "page_title": kwargs.get("page_title", "An article"),
        "goals": kwargs.get("goals", ["finish midterm"]),
    }
    return client.post("/predict", json=body)


# ---------------------------------------------------------------------------
# 1. LLM says is_essential=true → response surfaces it with source="llm"
# ---------------------------------------------------------------------------


def test_llm_essential_true_sets_response_fields(predict_client):
    classifier.llm = _llm_returning(
        '{"classification":"NEUTRAL","matched_goal":null,"confidence":0.9,'
        '"reason":"banking page","is_essential":true}'
    )
    r = _post_predict(predict_client)
    assert r.status_code == 200
    body = r.json()
    assert body["is_essential"] is True
    assert body["essentiality_source"] == "llm"
    # Classification itself is unchanged — essentiality is orthogonal.
    assert body["classification"] == "NEUTRAL"


# ---------------------------------------------------------------------------
# 2. LLM says is_essential=false → essentiality_source is null
# ---------------------------------------------------------------------------


def test_llm_essential_false_leaves_source_null(predict_client):
    classifier.llm = _llm_returning(
        '{"classification":"PRODUCTIVE","matched_goal":"finish midterm",'
        '"confidence":0.9,"reason":"r","is_essential":false}'
    )
    r = _post_predict(predict_client)
    assert r.status_code == 200
    body = r.json()
    assert body["is_essential"] is False
    assert body["essentiality_source"] is None


# ---------------------------------------------------------------------------
# 3. LLM omits the field entirely → defaults to false (graceful)
# ---------------------------------------------------------------------------


def test_llm_omitting_is_essential_defaults_to_false(predict_client):
    """An older prompt or a forgetful LLM might not return the field. The
    parser must default it to False rather than raise."""
    classifier.llm = _llm_returning(
        '{"classification":"NEUTRAL","matched_goal":null,"confidence":0.5,"reason":"r"}'
    )
    r = _post_predict(predict_client)
    assert r.status_code == 200
    body = r.json()
    assert body["is_essential"] is False
    assert body["essentiality_source"] is None


# ---------------------------------------------------------------------------
# 4. LLM returning a non-bool (string "true") → coerced to bool truthy
# ---------------------------------------------------------------------------


def test_llm_string_true_is_truthy(predict_client):
    """`bool("true")` is True in Python — accept it. Stricter parsing here
    would just turn into a more annoying false negative."""
    classifier.llm = _llm_returning(
        '{"classification":"NEUTRAL","matched_goal":null,"confidence":0.5,'
        '"reason":"r","is_essential":"true"}'
    )
    r = _post_predict(predict_client)
    assert r.status_code == 200
    body = r.json()
    assert body["is_essential"] is True
    assert body["essentiality_source"] == "llm"


# ---------------------------------------------------------------------------
# 5. Parse-failure fallback still has the new fields (False / None)
# ---------------------------------------------------------------------------


def test_parse_failure_fallback_sets_essential_false(predict_client):
    classifier.llm = _llm_returning("not json at all — model went off-script")
    r = _post_predict(predict_client)
    assert r.status_code == 200
    body = r.json()
    # Parse failed → NEUTRAL fallback. Essential fields must still be present
    # and safe defaults so the popup logic doesn't trip on missing keys.
    assert body["classification"] == "NEUTRAL"
    assert body["is_essential"] is False
    assert body["essentiality_source"] is None


# ---------------------------------------------------------------------------
# 6. ESSENTIAL is NOT a valid LLM classification — if the LLM tries to
# return it, it gets coerced back to NEUTRAL.
# ---------------------------------------------------------------------------


def test_llm_returning_essential_classification_is_coerced_to_neutral(predict_client):
    classifier.llm = _llm_returning(
        '{"classification":"ESSENTIAL","matched_goal":null,"confidence":0.9,'
        '"reason":"r","is_essential":true}'
    )
    r = _post_predict(predict_client)
    assert r.status_code == 200
    body = r.json()
    # ESSENTIAL is a derived UI state, not a label the LLM owns. The label
    # falls back to NEUTRAL, but the boolean is still respected.
    assert body["classification"] == "NEUTRAL"
    assert body["is_essential"] is True
