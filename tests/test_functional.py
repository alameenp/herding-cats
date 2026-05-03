from unittest.mock import MagicMock, patch

from fastapi.testclient import TestClient

from app.main import app
from app.model import classifier


def setup_module():
    with patch("app.model.get_provider", return_value=MagicMock()), patch(
        "app.model.mlflow_logger.configure"
    ):
        classifier.load()


def _client_with_mocks(llm_ok=True, classify_return=None):
    if classify_return is None:
        classify_return = {
            "classification": "PRODUCTIVE",
            "matched_goal": "G",
            "confidence": 0.9,
            "reason": "r",
            "prompt_version": "v1",
        }
    p1 = patch.object(classifier, "check_llm", return_value=llm_ok)
    p2 = patch.object(classifier, "classify", return_value=classify_return)
    p1.start()
    p2.start()
    return TestClient(app), [p1, p2]


def test_root():
    with TestClient(app) as c:
        assert c.get("/").status_code == 200


def test_health_healthy():
    c, patches = _client_with_mocks(llm_ok=True)
    try:
        r = c.get("/health")
        assert r.status_code == 200
        body = r.json()
        assert body["status"] == "healthy"
        assert body["llm_connected"] is True
        assert body["llm_provider"] in {"ollama", "anthropic", "openai", "gemini"}
        assert isinstance(body["llm_model"], str) and len(body["llm_model"]) > 0
    finally:
        [p.stop() for p in patches]


def test_health_unhealthy_when_llm_down():
    c, patches = _client_with_mocks(llm_ok=False)
    try:
        r = c.get("/health")
        body = r.json()
        assert body["llm_connected"] is False
        # provider + model still reported even when the probe failed — the
        # client wants to know *which* provider is down.
        assert body["llm_provider"] in {"ollama", "anthropic", "openai", "gemini"}
        assert isinstance(body["llm_model"], str) and len(body["llm_model"]) > 0
    finally:
        [p.stop() for p in patches]


def test_predict_valid():
    c, patches = _client_with_mocks(llm_ok=True)
    try:
        r = c.post(
            "/predict",
            json={"url": "https://x.com", "page_title": "t", "goals": ["g"]},
        )
        assert r.status_code == 200
    finally:
        [p.stop() for p in patches]


def test_predict_missing_fields_returns_422():
    with TestClient(app) as c:
        assert c.post("/predict", json={}).status_code == 422


def test_predict_empty_goals_rejected():
    with TestClient(app) as c:
        r = c.post(
            "/predict",
            json={"url": "https://x.com", "page_title": "t", "goals": []},
        )
    assert r.status_code == 422
    body = r.json()
    # FastAPI returns errors under "detail"; assert one of them mentions goals.
    detail = body.get("detail", [])
    assert any(
        "goals" in (err.get("loc") or []) or "goals" in str(err).lower()
        for err in (detail if isinstance(detail, list) else [{"msg": str(detail)}])
    )


def test_predict_returns_503_when_llm_down():
    c, patches = _client_with_mocks(llm_ok=False)
    try:
        r = c.post(
            "/predict",
            json={"url": "https://x.com", "page_title": "t", "goals": ["g"]},
        )
        assert r.status_code == 503
    finally:
        [p.stop() for p in patches]


def test_predict_long_url_within_limit():
    c, patches = _client_with_mocks(llm_ok=True)
    try:
        long_url = "https://x.com/" + "a" * 1000
        r = c.post(
            "/predict",
            json={"url": long_url, "page_title": "t", "goals": ["g"]},
        )
        assert r.status_code == 200
    finally:
        [p.stop() for p in patches]


def test_predict_url_over_limit_rejected():
    with TestClient(app) as c:
        long_url = "https://x.com/" + "a" * 10_000
        r = c.post(
            "/predict",
            json={"url": long_url, "page_title": "t", "goals": ["g"]},
        )
        assert r.status_code == 422


def test_predict_special_chars_in_title():
    c, patches = _client_with_mocks(llm_ok=True)
    try:
        r = c.post(
            "/predict",
            json={"url": "https://x.com", "page_title": "💥<script>{}", "goals": ["g"]},
        )
        assert r.status_code == 200
    finally:
        [p.stop() for p in patches]


def test_predict_falls_back_to_static_provider_with_no_goals():
    # Static provider needs request goals; without them and without other
    # configured providers, /predict should reject with 422.
    c, patches = _client_with_mocks(llm_ok=True)
    try:
        r = c.post(
            "/predict",
            json={"url": "https://x.com", "page_title": "t"},
        )
        assert r.status_code == 422
        assert "no goals available" in r.json()["detail"]
    finally:
        [p.stop() for p in patches]


def test_metrics_endpoint_exposed():
    with TestClient(app) as c:
        r = c.get("/metrics")
    assert r.status_code == 200
    body = r.text
    # Standard Prometheus text-exposition markers — proves the instrumentator
    # is wired and producing metrics.
    assert "# HELP" in body
    assert "# TYPE" in body


def test_goals_endpoint_default_static_returns_empty():
    with TestClient(app) as c:
        r = c.get("/goals")
        assert r.status_code == 200
        assert r.json() == []


def test_goals_endpoint_unknown_provider_skipped():
    with TestClient(app) as c:
        r = c.get("/goals?providers=does-not-exist")
        assert r.status_code == 200
        assert r.json() == []


def test_predict_curly_braces_do_not_break_template():
    # goals containing {} would break str.format — string.Template tolerates them
    c, patches = _client_with_mocks(llm_ok=True)
    try:
        r = c.post(
            "/predict",
            json={
                "url": "https://x.com",
                "page_title": "t",
                "goals": ["fix {bug} in code"],
            },
        )
        assert r.status_code == 200
    finally:
        [p.stop() for p in patches]
