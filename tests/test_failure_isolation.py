"""Failure-isolation integration tests.

Each test simulates a single dependency dying and asserts /predict still
serves a valid response. The only failure mode that surfaces to the client
is the LLM call itself failing — that returns 503. Everything else
(MLflow, memory writes, individual goal providers) is swallowed and logged.
"""

import random
from unittest.mock import MagicMock, patch

import pytest
from fastapi.testclient import TestClient

from app.goals.base import REGISTRY, Goal, UserContext, register
from app.llm.base import LLMResponse
from app.main import app
from app.model import classifier


def _fake_llm(text='{"classification":"PRODUCTIVE","matched_goal":null,"confidence":0.8,"reason":"r"}'):
    fake = MagicMock()
    fake.generate.return_value = LLMResponse(text=text, model="m", latency_ms=1.0)
    fake.is_available.return_value = True
    return fake


def setup_module():
    with patch("app.model.get_provider", return_value=MagicMock()), patch(
        "app.model.mlflow_logger.configure"
    ):
        classifier.load()


def _post_predict(client, goals=None, providers=None):
    body = {"url": "https://x.com", "page_title": "t"}
    if goals is not None:
        body["goals"] = goals
    if providers is not None:
        body["providers"] = providers
    return client.post("/predict", json=body)


# ---------------------------------------------------------------------------
# 1. MLflow down — /predict still 200.
# ---------------------------------------------------------------------------


def test_predict_works_when_mlflow_down():
    p1 = patch.object(classifier, "llm", _fake_llm())
    p2 = patch.object(classifier, "check_llm", return_value=True)
    # Make the underlying mlflow call raise. The wrapper in classify() and the
    # internal try/except in log_classification both have to swallow it.
    p3 = patch("app.mlflow_logger.mlflow.log_params", side_effect=RuntimeError("mlflow down"))
    p4 = patch("app.mlflow_logger.mlflow.start_run", side_effect=RuntimeError("mlflow down"))
    p1.start(); p2.start(); p3.start(); p4.start()
    try:
        r = _post_predict(TestClient(app), goals=["g"])
    finally:
        p1.stop(); p2.stop(); p3.stop(); p4.stop()
    assert r.status_code == 200
    assert r.json()["classification"] == "PRODUCTIVE"


# ---------------------------------------------------------------------------
# 2. One goal provider raises — others still resolve.
# ---------------------------------------------------------------------------


@pytest.fixture
def temp_registry():
    saved = REGISTRY.copy()
    yield REGISTRY
    REGISTRY.clear()
    REGISTRY.update(saved)


def test_predict_works_when_one_goal_provider_fails(temp_registry):
    @register("good_provider")
    class _Good:
        def is_configured(self):
            return True

        def fetch(self, ctx: UserContext):
            return [Goal(title="from-good", source="good_provider", external_id="A")]

    @register("bad_provider")
    class _Bad:
        def is_configured(self):
            return True

        def fetch(self, ctx: UserContext):
            raise RuntimeError("upstream 500")

    captured = {"goals": None}

    def _record(url, page_title, goals, **kw):
        captured["goals"] = goals
        return {
            "classification": "PRODUCTIVE",
            "matched_goal": None,
            "confidence": 0.5,
            "reason": "r",
            "prompt_version": "v1",
        }

    p1 = patch.object(classifier, "check_llm", return_value=True)
    p2 = patch.object(classifier, "classify", side_effect=_record)
    p1.start(); p2.start()
    try:
        r = _post_predict(
            TestClient(app), providers=["bad_provider", "good_provider"]
        )
    finally:
        p1.stop(); p2.stop()
    assert r.status_code == 200
    # Goals from the working provider made it through; the failing one was
    # skipped without taking the request down.
    assert captured["goals"] == ["from-good"]


# ---------------------------------------------------------------------------
# 3. Memory write fails — /predict still 200.
# ---------------------------------------------------------------------------


def test_predict_works_when_chromadb_unavailable(monkeypatch):
    monkeypatch.setattr("app.model.settings.MEMORY_ENABLE", True)
    fake_mem = MagicMock()
    fake_mem.add.side_effect = ConnectionError("chromadb unreachable")

    p1 = patch.object(classifier, "llm", _fake_llm())
    p2 = patch.object(classifier, "check_llm", return_value=True)
    p3 = patch.object(classifier, "memory", fake_mem)
    p1.start(); p2.start(); p3.start()
    try:
        r = _post_predict(TestClient(app), goals=["g"])
    finally:
        p1.stop(); p2.stop(); p3.stop()
    assert r.status_code == 200
    fake_mem.add.assert_called_once()


# ---------------------------------------------------------------------------
# 4. LLM down — /predict returns 503.
# ---------------------------------------------------------------------------


def test_predict_returns_503_when_llm_down():
    bad_llm = MagicMock()
    bad_llm.generate.side_effect = ConnectionError("upstream gone")
    bad_llm.is_available.return_value = True  # check_llm passes; generate fails

    p1 = patch.object(classifier, "llm", bad_llm)
    p2 = patch.object(classifier, "check_llm", return_value=True)
    p1.start(); p2.start()
    try:
        r = _post_predict(TestClient(app), goals=["g"])
    finally:
        p1.stop(); p2.stop()
    assert r.status_code == 503
    assert "LLM" in r.json()["detail"]


# ---------------------------------------------------------------------------
# 5. /health reflects the LLM probe.
# ---------------------------------------------------------------------------


def test_health_returns_503_when_llm_down():
    p = patch.object(classifier, "check_llm", return_value=False)
    p.start()
    try:
        r = TestClient(app).get("/health")
    finally:
        p.stop()
    assert r.status_code == 503
    body = r.json()
    assert body["status"] == "degraded"
    assert body["llm_connected"] is False
    assert body["llm_provider"] in {"ollama", "anthropic", "openai", "gemini"}
    # llm_model is reported even when the provider is down so the client
    # can show *which* model it expected to reach.
    assert isinstance(body["llm_model"], str) and len(body["llm_model"]) > 0


def test_health_returns_200_when_llm_up():
    p = patch.object(classifier, "check_llm", return_value=True)
    p.start()
    try:
        r = TestClient(app).get("/health")
    finally:
        p.stop()
    assert r.status_code == 200
    body = r.json()
    assert body["status"] == "healthy"
    assert body["llm_connected"] is True
    assert body["llm_provider"] in {"ollama", "anthropic", "openai", "gemini"}
    assert isinstance(body["llm_model"], str) and len(body["llm_model"]) > 0


# ---------------------------------------------------------------------------
# 6. /healthz is independent of dependencies.
# ---------------------------------------------------------------------------


def test_healthz_always_200():
    # LLM is "down" — /healthz should still return 200.
    p = patch.object(classifier, "check_llm", return_value=False)
    p.start()
    try:
        r = TestClient(app).get("/healthz")
    finally:
        p.stop()
    assert r.status_code == 200


# ---------------------------------------------------------------------------
# 7. Concurrent failures don't corrupt shared state.
# ---------------------------------------------------------------------------


def test_concurrent_requests_one_failure_does_not_affect_others():
    """50 concurrent /predict calls. The LLM raises 30% of the time. We must
    only ever see 200 or 503 — never another status code, never a hang —
    proving no shared state is corrupted by failing requests."""
    import asyncio

    rng = random.Random(42)

    def maybe_fail(*args, **kwargs):
        if rng.random() < 0.3:
            raise ConnectionError("transient")
        return LLMResponse(
            text='{"classification":"NEUTRAL","matched_goal":null,"confidence":0.5,"reason":"r"}',
            model="m",
            latency_ms=1.0,
        )

    flaky_llm = MagicMock()
    flaky_llm.generate.side_effect = maybe_fail
    flaky_llm.is_available.return_value = True

    p1 = patch.object(classifier, "llm", flaky_llm)
    p2 = patch.object(classifier, "check_llm", return_value=True)
    p1.start(); p2.start()
    try:
        client = TestClient(app)

        def one():
            return client.post(
                "/predict",
                json={"url": "https://x.com", "page_title": "t", "goals": ["g"]},
            )

        async def run_all():
            return await asyncio.gather(
                *[asyncio.to_thread(one) for _ in range(50)]
            )

        results = asyncio.run(run_all())
    finally:
        p1.stop(); p2.stop()

    codes = [r.status_code for r in results]
    assert set(codes) <= {200, 503}, f"unexpected status codes: {set(codes)}"
    n_503 = sum(1 for c in codes if c == 503)
    n_200 = sum(1 for c in codes if c == 200)
    assert n_503 + n_200 == 50
    # With seed=42 the failure rate lands somewhere in a sane band; assert
    # both classes are non-trivially represented rather than locking to an
    # exact split (random.Random is not thread-safe so the seed is best-effort).
    assert 5 <= n_503 <= 30
    assert 20 <= n_200 <= 45
