"""Wiring tests for the orthogonal `is_distracting` boolean signal.

Mirrors the structure of `test_predict_essential.py` — this PR introduces
`is_distracting` as a sibling-to-`is_essential` field on PredictResponse,
parsed by `_normalize`, surfaced by the /predict endpoint, and tagged by
`mlflow_logger.log_classification`. The PR also pins one extra invariant
that doesn't apply to `is_essential`: PRODUCTIVE classifications are
forced to `is_distracting=false` regardless of the LLM's emission, so a
confused model can't write a self-contradictory "you're being served AND
distracted" result.
"""

from unittest.mock import MagicMock, patch

import pytest
from fastapi.testclient import TestClient

from app.llm.base import LLMResponse
from app.main import app
from app.model import _normalize, classifier


def _llm_returning(text: str):
    fake = MagicMock()
    fake.generate.return_value = LLMResponse(text=text, model="m", latency_ms=1.0)
    fake.is_available.return_value = True
    return fake


def setup_module():
    with patch("app.model.get_provider", return_value=MagicMock()), patch(
        "app.model.mlflow_logger.configure"
    ):
        classifier.load()


@pytest.fixture
def predict_client():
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
# _normalize parse-time wiring — pin the parsing rules independently of the
# /predict transport so a future refactor of the response constructor can't
# silently regress them.
# ---------------------------------------------------------------------------


def test_normalize_parses_is_distracting_true_on_unproductive():
    out = _normalize(
        {
            "classification": "UNPRODUCTIVE",
            "matched_goal": None,
            "confidence": 0.95,
            "reason": "TikTok scroll",
            "is_essential": False,
            "is_distracting": True,
            "nudge": "Get back to work",
        }
    )
    assert out["is_distracting"] is True


def test_normalize_defaults_is_distracting_false_when_field_missing():
    # Old prompts that don't emit the field must still produce a valid
    # PredictResponse-compatible dict. Defaulting to False keeps the
    # field type-correct without changing prior behaviour.
    out = _normalize(
        {
            "classification": "NEUTRAL",
            "matched_goal": None,
            "confidence": 0.7,
            "reason": "email",
            "is_essential": False,
        }
    )
    assert out["is_distracting"] is False


def test_normalize_forces_is_distracting_false_on_productive_classification():
    # The contract: a PRODUCTIVE page is never is_distracting by
    # definition (the user is being served, not pulled away). If the
    # LLM emits is_distracting=true on a PRODUCTIVE verdict, we treat
    # the latter as the contradiction signal and force is_distracting
    # back to False — so the downstream strict-mode promotion logic
    # never sees a self-contradictory pair.
    out = _normalize(
        {
            "classification": "PRODUCTIVE",
            "matched_goal": "finish midterm",
            "confidence": 0.95,
            "reason": "ML paper directly relevant",
            "is_essential": False,
            "is_distracting": True,
        }
    )
    assert out["is_distracting"] is False
    assert out["classification"] == "PRODUCTIVE"


# ---------------------------------------------------------------------------
# /predict endpoint round-trip — the field flows from _normalize through
# PredictResponse without being dropped by the constructor.
# ---------------------------------------------------------------------------


def test_endpoint_surfaces_is_distracting_true(predict_client):
    classifier.llm = _llm_returning(
        '{"classification":"UNPRODUCTIVE","matched_goal":null,"confidence":0.9,'
        '"reason":"tiktok scroll","is_essential":false,"is_distracting":true,'
        '"nudge":"back to study"}'
    )
    r = _post_predict(predict_client)
    assert r.status_code == 200
    body = r.json()
    assert body["is_distracting"] is True
    # Other fields unchanged — is_distracting is orthogonal.
    assert body["classification"] == "UNPRODUCTIVE"
    assert body["is_essential"] is False


def test_endpoint_defaults_is_distracting_false_when_omitted_by_llm(predict_client):
    # Old prompts that don't emit the field render the response as
    # `is_distracting: false`. Backward compatibility check — extension
    # clients can rely on the boolean always being present.
    classifier.llm = _llm_returning(
        '{"classification":"NEUTRAL","matched_goal":null,"confidence":0.7,'
        '"reason":"email","is_essential":false}'
    )
    r = _post_predict(predict_client)
    assert r.status_code == 200
    body = r.json()
    assert body["is_distracting"] is False


def test_endpoint_forces_is_distracting_false_on_productive(predict_client):
    # End-to-end version of the contradiction-suppression invariant
    # from _normalize. Even with the LLM trying to emit
    # PRODUCTIVE+is_distracting=true, the endpoint serialises False.
    classifier.llm = _llm_returning(
        '{"classification":"PRODUCTIVE","matched_goal":"finish midterm",'
        '"confidence":0.95,"reason":"ML paper","is_essential":false,'
        '"is_distracting":true}'
    )
    r = _post_predict(predict_client)
    assert r.status_code == 200
    body = r.json()
    assert body["classification"] == "PRODUCTIVE"
    assert body["is_distracting"] is False


# ---------------------------------------------------------------------------
# MLflow tag — boolean-only, no user content. The tag is the
# `is_distracting` boolean lower-cased, mirroring `is_essential`.
# ---------------------------------------------------------------------------


def test_mlflow_logger_tags_is_distracting():
    from app import mlflow_logger

    captured = {}

    def fake_set_tags(tags):
        captured.update(tags)

    fake_run = MagicMock()
    fake_run.__enter__ = lambda *a: fake_run
    fake_run.__exit__ = lambda *a: None

    with patch("app.mlflow_logger.mlflow.set_experiment"), patch(
        "app.mlflow_logger.mlflow.start_run", return_value=fake_run
    ), patch("app.mlflow_logger.mlflow.set_tags", side_effect=fake_set_tags), patch(
        "app.mlflow_logger.mlflow.log_params"
    ), patch("app.mlflow_logger.mlflow.log_metrics"), patch(
        "app.mlflow_logger._active_model_name", return_value="m"
    ):
        # Force the "configured" branch so log_classification proceeds.
        mlflow_logger._configured = True
        mlflow_logger.log_classification(
            {"url": "https://x.com", "page_title": "x", "goals": ["g"]},
            {
                "classification": "NEUTRAL",
                "matched_goal": None,
                "is_essential": False,
                "is_distracting": True,
            },
            42.0,
        )
    assert captured.get("is_distracting") == "true"


def test_mlflow_logger_tags_is_distracting_defaults_false():
    from app import mlflow_logger

    captured = {}

    def fake_set_tags(tags):
        captured.update(tags)

    fake_run = MagicMock()
    fake_run.__enter__ = lambda *a: fake_run
    fake_run.__exit__ = lambda *a: None

    with patch("app.mlflow_logger.mlflow.set_experiment"), patch(
        "app.mlflow_logger.mlflow.start_run", return_value=fake_run
    ), patch("app.mlflow_logger.mlflow.set_tags", side_effect=fake_set_tags), patch(
        "app.mlflow_logger.mlflow.log_params"
    ), patch("app.mlflow_logger.mlflow.log_metrics"), patch(
        "app.mlflow_logger._active_model_name", return_value="m"
    ):
        mlflow_logger._configured = True
        mlflow_logger.log_classification(
            {"url": "https://x.com", "page_title": "x", "goals": ["g"]},
            {"classification": "PRODUCTIVE", "matched_goal": "g", "is_essential": False},
            42.0,
        )
    assert captured.get("is_distracting") == "false"
