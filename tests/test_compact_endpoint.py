"""POST /compact takes a list of RecentEvents from the client and returns one
LLM-generated summary per (domain, classification) group."""

from datetime import datetime, timezone
from unittest.mock import MagicMock, patch

from fastapi.testclient import TestClient

from app.constants import Classification
from app.llm.base import LLMResponse
from app.main import app
from app.model import classifier


def setup_module():
    with patch("app.model.get_provider", return_value=MagicMock()), patch(
        "app.model.mlflow_logger.configure"
    ):
        classifier.load()


def _event(url, classification):
    return {
        "url": url,
        "page_title": "t",
        "classification": classification,
        "timestamp": datetime.now(timezone.utc).isoformat(),
    }


def _fake_llm(summary_text="user spends time here"):
    fake = MagicMock()
    fake.generate.return_value = LLMResponse(
        text=summary_text, model="m", latency_ms=1.0
    )
    fake.is_available.return_value = True
    return fake


def test_compact_returns_one_summary_per_group():
    fake = _fake_llm()
    p1 = patch.object(classifier, "llm", fake)
    p2 = patch.object(classifier, "check_llm", return_value=True)
    p1.start()
    p2.start()
    try:
        r = TestClient(app).post(
            "/compact",
            json={
                "events": [
                    _event("https://twitter.com/feed", Classification.UNPRODUCTIVE.value),
                    _event("https://twitter.com/notif", Classification.UNPRODUCTIVE.value),
                    _event("https://arxiv.org/abs/2401", Classification.PRODUCTIVE.value),
                ]
            },
        )
    finally:
        p1.stop()
        p2.stop()

    assert r.status_code == 200
    body = r.json()
    # two groups: (twitter.com, UNPRODUCTIVE), (arxiv.org, PRODUCTIVE)
    assert len(body["summaries"]) == 2
    assert all(isinstance(s, str) and s for s in body["summaries"])
    assert fake.generate.call_count == 2


def test_compact_rejects_empty_event_list():
    with TestClient(app) as c:
        r = c.post("/compact", json={"events": []})
    assert r.status_code == 422


def test_compact_503_when_llm_down():
    p = patch.object(classifier, "check_llm", return_value=False)
    p.start()
    try:
        r = TestClient(app).post(
            "/compact",
            json={"events": [_event("https://x.com", Classification.NEUTRAL.value)]},
        )
    finally:
        p.stop()
    assert r.status_code == 503


def test_compact_skips_groups_whose_llm_call_fails():
    fake = MagicMock()
    fake.generate.side_effect = RuntimeError("boom")
    fake.is_available.return_value = True
    p1 = patch.object(classifier, "llm", fake)
    p2 = patch.object(classifier, "check_llm", return_value=True)
    p1.start()
    p2.start()
    try:
        r = TestClient(app).post(
            "/compact",
            json={
                "events": [
                    _event("https://twitter.com/feed", Classification.UNPRODUCTIVE.value),
                ]
            },
        )
    finally:
        p1.stop()
        p2.stop()
    assert r.status_code == 200
    assert r.json()["summaries"] == []
