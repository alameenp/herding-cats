"""Tests for /extract-goals — schema validation, abuse checks, and the
extractor's parsing/validation contract."""

from unittest.mock import MagicMock, patch

import pytest
from fastapi.testclient import TestClient

from app import abuse, extractor
from app.llm.base import LLMResponse
from app.main import app
from app.model import classifier


SAMPLE_TRANSCRIPT = """
Standup notes — Tuesday

Alex: I'll finish the ML midterm review by Friday and send the slides
to the team. Need to also update the project README before the demo.

Sam: I'm going to investigate the slow query on the orders endpoint.
Will pair with Jordan tomorrow afternoon.

Jordan: Reviewing PR #482 today. Also, opinion: I think we should
switch to a different vector DB. Open question — do we have budget?

Decisions:
- Approve the new design system tokens.
- Defer the auth refactor to Q3.
"""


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


@pytest.fixture(autouse=True)
def _reset_state():
    extractor.reset_for_tests()
    abuse.reset_for_tests()
    yield
    extractor.reset_for_tests()
    abuse.reset_for_tests()


@pytest.fixture
def client():
    p = patch.object(classifier, "check_llm", return_value=True)
    p.start()
    try:
        yield TestClient(app)
    finally:
        p.stop()


# ---------------------------------------------------------------------------
# Schema validation
# ---------------------------------------------------------------------------


def test_text_below_min_length_is_422(client):
    r = client.post("/extract-goals", json={"text": "hi"})
    assert r.status_code == 422


def test_empty_text_is_422(client):
    r = client.post("/extract-goals", json={"text": ""})
    assert r.status_code == 422


def test_text_above_50kb_is_422(client):
    r = client.post("/extract-goals", json={"text": "x" * 50_001})
    assert r.status_code == 422


# ---------------------------------------------------------------------------
# Happy path: realistic transcript -> parsed goals
# ---------------------------------------------------------------------------


def test_realistic_transcript_returns_goals(client):
    classifier.llm = _llm_returning(
        '{"goals": ['
        '"Finish ML midterm review by Friday",'
        '"Send slides to the team",'
        '"Update the project README before the demo",'
        '"Investigate the slow query on the orders endpoint",'
        '"Pair with Jordan tomorrow afternoon",'
        '"Review PR #482"'
        "]}"
    )
    r = client.post("/extract-goals", json={"text": SAMPLE_TRANSCRIPT})
    assert r.status_code == 200
    body = r.json()
    assert 3 <= len(body["goals"]) <= 7
    for g in body["goals"]:
        assert 5 <= len(g) <= 200


# ---------------------------------------------------------------------------
# Validator behaviour
# ---------------------------------------------------------------------------


def test_extractor_drops_too_short_and_too_long_goals(client):
    classifier.llm = _llm_returning(
        '{"goals": ["x", "Finish ARIMA homework", "' + "y" * 250 + '"]}'
    )
    r = client.post("/extract-goals", json={"text": "any input over ten chars"})
    assert r.status_code == 200
    assert r.json()["goals"] == ["Finish ARIMA homework"]


def test_extractor_dedupes_case_insensitive(client):
    classifier.llm = _llm_returning(
        '{"goals": ["Finish ARIMA homework", "finish arima homework", '
        '"Send weekly report"]}'
    )
    r = client.post("/extract-goals", json={"text": "any input over ten chars"})
    assert r.status_code == 200
    assert r.json()["goals"] == [
        "Finish ARIMA homework",
        "Send weekly report",
    ]


def test_extractor_strips_bullet_markers(client):
    classifier.llm = _llm_returning(
        '{"goals": ["1. Finish ARIMA homework", "- Send weekly report", '
        '"* Review PR #482"]}'
    )
    r = client.post("/extract-goals", json={"text": "any input over ten chars"})
    assert r.status_code == 200
    assert r.json()["goals"] == [
        "Finish ARIMA homework",
        "Send weekly report",
        "Review PR #482",
    ]


def test_extractor_caps_at_20(client):
    fake_goals = [f"Action item number {i:02d}" for i in range(30)]
    body = {"goals": fake_goals}
    import json as _json
    classifier.llm = _llm_returning(_json.dumps(body))
    r = client.post("/extract-goals", json={"text": "any input over ten chars"})
    assert r.status_code == 200
    assert len(r.json()["goals"]) == 20


def test_extractor_returns_empty_on_unparseable_response(client):
    classifier.llm = _llm_returning("the model decided to free-form prose today")
    r = client.post("/extract-goals", json={"text": "any input over ten chars"})
    assert r.status_code == 200
    assert r.json()["goals"] == []


def test_extractor_returns_empty_when_goals_not_a_list(client):
    classifier.llm = _llm_returning('{"goals": "Finish ARIMA homework"}')
    r = client.post("/extract-goals", json={"text": "any input over ten chars"})
    assert r.status_code == 200
    assert r.json()["goals"] == []


# ---------------------------------------------------------------------------
# Abuse: quota + budget
# ---------------------------------------------------------------------------


def test_quota_blocks_at_limit(client, monkeypatch):
    monkeypatch.setattr("app.main.settings.DAILY_QUOTA_PER_IP", 2)
    classifier.llm = _llm_returning('{"goals": ["Finish midterm"]}')
    body = {"text": "any input over ten chars"}
    assert client.post("/extract-goals", json=body).status_code == 200
    assert client.post("/extract-goals", json=body).status_code == 200
    r = client.post("/extract-goals", json=body)
    assert r.status_code == 429
    assert "daily quota exceeded" in r.json()["detail"]


def test_byo_key_bypasses_quota(client, monkeypatch):
    monkeypatch.setattr("app.main.settings.DAILY_QUOTA_PER_IP", 1)
    classifier.llm = _llm_returning('{"goals": ["Finish midterm"]}')
    body = {"text": "any input over ten chars"}
    headers = {"X-User-API-Key": "sk-mine"}
    for _ in range(5):
        r = client.post("/extract-goals", json=body, headers=headers)
        assert r.status_code == 200, r.text


def test_quota_decrements_on_llm_failure(client, monkeypatch):
    monkeypatch.setattr("app.main.settings.DAILY_QUOTA_PER_IP", 3)
    monkeypatch.setattr("app.main.settings.LLM_PROVIDER", "anthropic")

    classifier.llm.generate.side_effect = ConnectionError("simulated outage")
    classifier.llm.is_available.return_value = True

    budget_before = abuse.current_budget_usd()
    r = client.post("/extract-goals", json={"text": "any input over ten chars"})
    assert r.status_code == 503

    # Budget unchanged (only added on success).
    assert abuse.current_budget_usd() == budget_before
    # Quota counter rolled back — should still be able to make 3 calls.
    classifier.llm.generate.side_effect = None
    classifier.llm.generate.return_value = LLMResponse(
        text='{"goals": ["Finish midterm"]}', model="m", latency_ms=1.0
    )
    for _ in range(3):
        assert (
            client.post("/extract-goals", json={"text": "any input over ten chars"}).status_code
            == 200
        )
    assert (
        client.post("/extract-goals", json={"text": "any input over ten chars"}).status_code
        == 429
    )
