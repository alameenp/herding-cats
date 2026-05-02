"""Abuse-prevention tests: per-IP daily quota, BYO-key bypass, origin guard,
daily LLM budget cap. All scenarios use TestClient and mock the LLM."""

from datetime import date, timedelta
from unittest.mock import MagicMock, patch

import pytest
from fastapi.testclient import TestClient

from app import abuse
from app.llm.base import LLMResponse
from app.main import app
from app.model import classifier


def _fake_llm():
    fake = MagicMock()
    fake.generate.return_value = LLMResponse(
        text='{"classification":"NEUTRAL","matched_goal":null,"confidence":0.5,"reason":"r"}',
        model="m",
        latency_ms=1.0,
    )
    fake.is_available.return_value = True
    return fake


def setup_module():
    with patch("app.model.get_provider", return_value=MagicMock()), patch(
        "app.model.mlflow_logger.configure"
    ):
        classifier.load()


@pytest.fixture(autouse=True)
def _reset_abuse_state():
    """Quota and budget counters are module-level — clear them between tests
    so state doesn't leak."""
    abuse.reset_for_tests()
    yield
    abuse.reset_for_tests()


@pytest.fixture
def predict_client():
    """TestClient with the LLM and check_llm patched, ready to take /predict
    calls without hitting any real provider."""
    p1 = patch.object(classifier, "llm", _fake_llm())
    p2 = patch.object(classifier, "check_llm", return_value=True)
    p3 = patch("app.model.mlflow_logger.log_classification")
    p1.start()
    p2.start()
    p3.start()
    try:
        yield TestClient(app)
    finally:
        p1.stop()
        p2.stop()
        p3.stop()


def _post_predict(client, headers=None):
    return client.post(
        "/predict",
        json={"url": "https://x.com", "page_title": "t", "goals": ["g"]},
        headers=headers or {},
    )


# ---------------------------------------------------------------------------
# 1. 51st request from same IP within a day returns 429.
# ---------------------------------------------------------------------------


def test_quota_blocks_at_limit(predict_client, monkeypatch):
    monkeypatch.setattr("app.main.settings.DAILY_QUOTA_PER_IP", 50)
    for i in range(50):
        r = _post_predict(predict_client)
        assert r.status_code == 200, f"call #{i + 1} should succeed"
    r = _post_predict(predict_client)
    assert r.status_code == 429
    assert "daily quota exceeded" in r.json()["detail"]
    assert "bring your own API key" in r.json()["detail"]


# ---------------------------------------------------------------------------
# 2. Date roll resets the counter.
# ---------------------------------------------------------------------------


def test_quota_resets_on_new_day(predict_client, monkeypatch):
    monkeypatch.setattr("app.main.settings.DAILY_QUOTA_PER_IP", 2)
    # Use up today's quota.
    assert _post_predict(predict_client).status_code == 200
    assert _post_predict(predict_client).status_code == 200
    assert _post_predict(predict_client).status_code == 429

    # Advance the abuse module's idea of "today" by a day. The next request
    # should slip through because the per-IP counter was filed under
    # yesterday's date.
    real_today = abuse._today()
    monkeypatch.setattr(abuse, "_today", lambda: real_today + timedelta(days=1))
    r = _post_predict(predict_client)
    assert r.status_code == 200


# ---------------------------------------------------------------------------
# 3. BYO key header bypasses the quota.
# ---------------------------------------------------------------------------


def test_byo_key_exempt_from_quota(predict_client, monkeypatch):
    monkeypatch.setattr("app.main.settings.DAILY_QUOTA_PER_IP", 2)
    headers = {"X-User-API-Key": "sk-user-supplied"}
    # Without BYO: 3rd anonymous request 429s.
    for _ in range(2):
        assert _post_predict(predict_client).status_code == 200
    # BYO requests don't touch the counter — make 5 of them, all succeed.
    for _ in range(5):
        r = _post_predict(predict_client, headers=headers)
        assert r.status_code == 200, r.text


# ---------------------------------------------------------------------------
# 4 & 5. Origin guard.
# ---------------------------------------------------------------------------


def test_origin_guard_blocks_disallowed(predict_client, monkeypatch):
    pattern = r"^(chrome-extension://.*|http://localhost:.*)$"
    monkeypatch.setattr("app.main.settings.ALLOWED_ORIGINS_REGEX", pattern)
    r = _post_predict(predict_client, headers={"Origin": "https://evil.example"})
    assert r.status_code == 403
    assert r.json()["detail"] == "origin not allowed"


def test_origin_guard_allows_chrome_extension(predict_client, monkeypatch):
    pattern = r"^(chrome-extension://.*|http://localhost:.*)$"
    monkeypatch.setattr("app.main.settings.ALLOWED_ORIGINS_REGEX", pattern)
    r = _post_predict(
        predict_client, headers={"Origin": "chrome-extension://abcdefghi"}
    )
    assert r.status_code == 200


def test_origin_guard_skips_health_endpoints(monkeypatch):
    """/health, /healthz, /metrics must work even from a disallowed origin —
    they're for ops tooling and uptime checks."""
    pattern = r"^(chrome-extension://.*)$"
    monkeypatch.setattr("app.main.settings.ALLOWED_ORIGINS_REGEX", pattern)
    p = patch.object(classifier, "check_llm", return_value=True)
    p.start()
    try:
        c = TestClient(app)
        for path in ("/healthz", "/health", "/metrics"):
            r = c.get(path, headers={"Origin": "https://evil.example"})
            assert r.status_code == 200, f"{path} blocked unexpectedly"
    finally:
        p.stop()


# ---------------------------------------------------------------------------
# 6. Budget cap blocks /predict.
# ---------------------------------------------------------------------------


def test_budget_cap_blocks_at_limit(predict_client, monkeypatch):
    # Set the budget very low and use a provider with a non-zero per-call cost
    # so a single classification pushes us over.
    monkeypatch.setattr("app.main.settings.DAILY_LLM_BUDGET_USD", 0.0001)
    monkeypatch.setattr("app.main.settings.LLM_PROVIDER", "anthropic")

    # First call is allowed (budget=0 starts under cap); cost is added on
    # success and pushes us over. Second call sees the cap exceeded.
    r1 = _post_predict(predict_client)
    assert r1.status_code == 200
    r2 = _post_predict(predict_client)
    assert r2.status_code == 503
    assert r2.json()["detail"] == "service paused — daily budget reached"


def test_budget_check_resets_on_new_day(predict_client, monkeypatch):
    monkeypatch.setattr("app.main.settings.DAILY_LLM_BUDGET_USD", 0.0001)
    monkeypatch.setattr("app.main.settings.LLM_PROVIDER", "anthropic")

    # Burn the budget today.
    assert _post_predict(predict_client).status_code == 200
    assert _post_predict(predict_client).status_code == 503

    # Roll the date forward — budget resets.
    real_today = abuse._today()
    monkeypatch.setattr(abuse, "_today", lambda: real_today + timedelta(days=1))
    assert _post_predict(predict_client).status_code == 200


# ---------------------------------------------------------------------------
# 7. LLM failure path: quota and budget must roll back so a 503 doesn't
# silently consume one of the user's daily classifications or the instance
# spend cap.
# ---------------------------------------------------------------------------


def test_quota_decrements_on_llm_failure(predict_client, monkeypatch):
    """If the LLM call raises, /predict returns 503 AND the quota counter
    rolls back AND the budget counter doesn't move. Otherwise an outage
    chips away at every active user's daily allowance."""
    monkeypatch.setattr("app.main.settings.DAILY_QUOTA_PER_IP", 5)
    monkeypatch.setattr("app.main.settings.LLM_PROVIDER", "anthropic")

    # Make the LLM raise on every call so classify() raises LLMUnavailable.
    classifier.llm.generate.side_effect = ConnectionError("simulated outage")

    budget_before = abuse.current_budget_usd()
    r = _post_predict(predict_client)
    assert r.status_code == 503
    assert "LLM unavailable" in r.json()["detail"]

    # Budget never grew — we only charge after a successful call.
    assert abuse.current_budget_usd() == budget_before

    # Quota counter is back at zero — user can still make 5 requests today.
    classifier.llm.generate.side_effect = None  # restore for follow-up calls
    classifier.llm.generate.return_value = LLMResponse(
        text='{"classification":"NEUTRAL","matched_goal":null,"confidence":0.5,"reason":"r"}',
        model="m",
        latency_ms=1.0,
    )
    for i in range(5):
        ok = _post_predict(predict_client)
        assert ok.status_code == 200, f"call #{i + 1} after rollback should succeed"
    # 6th call hits the cap.
    assert _post_predict(predict_client).status_code == 429
