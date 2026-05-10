"""POST /summary builds the end-of-day review.

Three core paths covered:
  1. Empty events → skip the LLM entirely; return the canned "quiet day".
  2. Populated events → LLM is called; response is parsed into SummaryResponse.
  3. LLM returns garbage → fallback SummaryResponse, no 5xx.
"""

from datetime import datetime, timezone
from unittest.mock import MagicMock, patch

from fastapi.testclient import TestClient

from app.constants import Classification
from app.llm.base import LLMResponse
from app.main import app
from app.model import classifier
from app.summarizer import summarize_day, _reload_template_for_tests
from app.schemas import SummaryRequest, RecentEvent


def setup_module():
    # Same trick test_compact_endpoint uses — load the classifier without
    # touching a real provider or MLflow.
    with patch("app.model.get_provider", return_value=MagicMock()), patch(
        "app.model.mlflow_logger.configure"
    ):
        classifier.load()
    _reload_template_for_tests()


def _event(url, classification, page_title="t"):
    return {
        "url": url,
        "page_title": page_title,
        "classification": classification,
        "timestamp": datetime.now(timezone.utc).isoformat(),
    }


def _fake_llm(text):
    fake = MagicMock()
    fake.generate.return_value = LLMResponse(text=text, model="m", latency_ms=1.0)
    fake.is_available.return_value = True
    return fake


# ---------------------------------------------------------------------------
# Endpoint integration
# ---------------------------------------------------------------------------


def test_summary_empty_events_skips_llm_and_returns_quiet_day():
    fake = _fake_llm("should not be called")
    with patch.object(classifier, "llm", fake), patch.object(
        classifier, "check_llm", return_value=True
    ):
        r = TestClient(app).post(
            "/summary",
            json={
                "events": [],
                "focus_log": {},
                "active_goals": [],
            },
        )
    assert r.status_code == 200
    body = r.json()
    assert "quiet day" in body["summary"].lower()
    assert body["wins"] == []
    assert body["gaps"] == []
    assert body["tomorrow_suggestion"] is None
    # The whole point — LLM is never invoked when there's nothing to review.
    assert fake.generate.call_count == 0


def test_summary_populated_events_calls_llm_and_returns_review():
    fake = _fake_llm(
        '{"summary": "Para 1.\\n\\nPara 2.\\n\\nPara 3.", '
        '"wins": ["Finished midterm review"], '
        '"gaps": ["twitter.com 4 visits"], '
        '"tomorrow_suggestion": "Block twitter 9-noon."}'
    )
    with patch.object(classifier, "llm", fake), patch.object(
        classifier, "check_llm", return_value=True
    ):
        r = TestClient(app).post(
            "/summary",
            json={
                "events": [
                    _event("https://twitter.com/home", "UNPRODUCTIVE"),
                    _event("https://arxiv.org/abs/2401.0001", "PRODUCTIVE"),
                ],
                "focus_log": {"Finish midterm": 30.0},
                "active_goals": ["Finish midterm"],
                "user_profile": {"name": "Alex", "tone": "direct"},
            },
        )
    assert r.status_code == 200
    body = r.json()
    assert "Para 1." in body["summary"]
    assert body["wins"] == ["Finished midterm review"]
    assert body["gaps"] == ["twitter.com 4 visits"]
    assert body["tomorrow_suggestion"] == "Block twitter 9-noon."
    assert fake.generate.call_count == 1


def test_summary_parse_failure_returns_fallback_not_500():
    fake = _fake_llm("not even close to JSON, sorry")
    with patch.object(classifier, "llm", fake), patch.object(
        classifier, "check_llm", return_value=True
    ):
        r = TestClient(app).post(
            "/summary",
            json={
                "events": [_event("https://twitter.com/", "UNPRODUCTIVE")],
                "focus_log": {},
                "active_goals": [],
            },
        )
    # The user gets a degraded review, not an error — they shouldn't see
    # a 500 just because the LLM forgot to emit JSON.
    assert r.status_code == 200
    body = r.json()
    assert "couldn't be formatted" in body["summary"]
    assert body["wins"] == []
    assert body["gaps"] == []


# ---------------------------------------------------------------------------
# Direct summarize_day() unit tests — exercise the off_track + focus_log
# wiring without going through HTTP.
# ---------------------------------------------------------------------------


def test_summarize_day_includes_off_track_counts_in_prompt():
    fake = _fake_llm(
        '{"summary": "x", "wins": [], "gaps": [], "tomorrow_suggestion": null}'
    )
    req = SummaryRequest(
        events=[
            RecentEvent(
                url="https://twitter.com/x",
                page_title="t",
                classification=Classification.UNPRODUCTIVE.value,
                timestamp=datetime.now(timezone.utc),
            ),
            RecentEvent(
                url="https://twitter.com/y",
                page_title="t",
                classification=Classification.UNPRODUCTIVE.value,
                timestamp=datetime.now(timezone.utc),
            ),
            RecentEvent(
                url="https://reddit.com/r/funny",
                page_title="t",
                classification=Classification.UNPRODUCTIVE.value,
                timestamp=datetime.now(timezone.utc),
            ),
            RecentEvent(
                url="https://arxiv.org/abs/foo",
                page_title="t",
                classification=Classification.PRODUCTIVE.value,
                timestamp=datetime.now(timezone.utc),
            ),
        ],
        focus_log={"Finish midterm": 30.0},
        active_goals=["Finish midterm"],
    )
    summarize_day(fake, req)
    # The prompt should mention each off-track domain with its count, and
    # PRODUCTIVE pages must NOT appear in the off-track block.
    prompt = fake.generate.call_args[0][0]
    assert "twitter.com: 2" in prompt
    assert "reddit.com: 1" in prompt
    assert "arxiv.org" not in prompt
    # Focus log appears in its own block.
    assert "Finish midterm: 30" in prompt


def test_summarize_day_empty_events_returns_canned_response_without_calling_llm():
    fake = _fake_llm("should not be called")
    resp = summarize_day(
        fake,
        SummaryRequest(events=[], focus_log={}, active_goals=[]),
    )
    assert "Quiet day" in resp.summary
    assert resp.tomorrow_suggestion is None
    assert fake.generate.call_count == 0
