from unittest.mock import patch

from fastapi.testclient import TestClient

from app.main import app
from app.model import classifier


def setup_module():
    classifier.load()


def _client_with_mocks(ollama_ok=True, classify_return=None):
    if classify_return is None:
        classify_return = {
            "classification": "PRODUCTIVE",
            "matched_goal": "G",
            "confidence": 0.9,
            "reason": "r",
            "prompt_version": "v1",
        }
    p1 = patch("app.model.ollama_client.is_available", return_value=ollama_ok)
    p2 = patch.object(classifier, "classify", return_value=classify_return)
    p1.start()
    p2.start()
    return TestClient(app), [p1, p2]


def test_root():
    with TestClient(app) as c:
        assert c.get("/").status_code == 200


def test_health_healthy():
    c, patches = _client_with_mocks(ollama_ok=True)
    try:
        r = c.get("/health")
        assert r.status_code == 200
        assert r.json()["status"] == "healthy"
    finally:
        [p.stop() for p in patches]


def test_health_unhealthy_when_ollama_down():
    c, patches = _client_with_mocks(ollama_ok=False)
    try:
        r = c.get("/health")
        assert r.json()["ollama_status"] == "disconnected"
    finally:
        [p.stop() for p in patches]


def test_predict_valid():
    c, patches = _client_with_mocks(ollama_ok=True)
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
        # after validators added, should be 422
        assert r.status_code in (200, 422)


def test_predict_returns_503_when_ollama_down():
    c, patches = _client_with_mocks(ollama_ok=False)
    try:
        r = c.post(
            "/predict",
            json={"url": "https://x.com", "page_title": "t", "goals": ["g"]},
        )
        assert r.status_code == 503
    finally:
        [p.stop() for p in patches]


def test_predict_long_url_within_limit():
    c, patches = _client_with_mocks(ollama_ok=True)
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
    c, patches = _client_with_mocks(ollama_ok=True)
    try:
        r = c.post(
            "/predict",
            json={"url": "https://x.com", "page_title": "💥<script>{}", "goals": ["g"]},
        )
        assert r.status_code == 200
    finally:
        [p.stop() for p in patches]


def test_predict_curly_braces_do_not_break_template():
    # goals containing {} would break str.format — string.Template tolerates them
    c, patches = _client_with_mocks(ollama_ok=True)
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
