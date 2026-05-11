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


# ---------------------------------------------------------------------------
# v2 multi-person mode (user_name present)
# ---------------------------------------------------------------------------


def _v2_response(items: list[dict]) -> str:
    """Build the JSON shape the v2 prompt asks the LLM to emit."""
    import json as _json

    return _json.dumps({"items": items})


def test_v2_multi_person_filters_user_items_via_name_and_alias(client):
    # Transcript-style mock — Alex (the requester) gets one item via
    # name match, one via the "AP" alias; Sam and Jordan are noise.
    classifier.llm = _llm_returning(
        _v2_response(
            [
                {"text": "Finish ML midterm review", "assignee": "Alex", "is_user": True, "due_date": None},
                {"text": "Investigate slow query on /orders", "assignee": "Sam", "is_user": False, "due_date": None},
                {"text": "Send the launch checklist", "assignee": "AP", "is_user": True, "due_date": "2026-05-15"},
                {"text": "Review PR #482", "assignee": "Jordan", "is_user": False, "due_date": None},
            ]
        )
    )
    r = client.post(
        "/extract-goals",
        json={
            "text": SAMPLE_TRANSCRIPT,
            "user_name": "Alex",
            "user_aliases": ["AP", "alex@example.com"],
        },
    )
    assert r.status_code == 200, r.text
    body = r.json()
    # `goals` is the user-only subset (for /predict).
    assert body["goals"] == [
        "Finish ML midterm review",
        "Send the launch checklist",
    ]
    # `all_items` carries the full attributed list (for the "Also
    # extracted" panel in the options page).
    assert len(body["all_items"]) == 4
    assert {it["assignee"] for it in body["all_items"]} == {"Alex", "Sam", "AP", "Jordan"}
    # is_user is preserved on each item so the extension can render
    # the two groups without recomputing.
    user_flags = {it["text"]: it["is_user"] for it in body["all_items"]}
    assert user_flags["Finish ML midterm review"] is True
    assert user_flags["Investigate slow query on /orders"] is False


def test_empty_user_name_falls_back_to_v1(client):
    # No user_name → v1 prompt → response shape is goals: [..] only.
    # Backend still wraps in the new schema; all_items defaults to [].
    classifier.llm = _llm_returning(
        '{"goals": ["Finish midterm", "Send slides", "Review PR"]}'
    )
    r = client.post(
        "/extract-goals",
        json={"text": SAMPLE_TRANSCRIPT, "user_name": ""},
    )
    assert r.status_code == 200
    body = r.json()
    # Every extracted item lands in goals (no per-person filter).
    assert body["goals"] == ["Finish midterm", "Send slides", "Review PR"]
    assert body["all_items"] == []


def test_v2_picks_up_we_should_and_you_should_as_user_items(client):
    # The prompt instructs the LLM to flag "we should" / "you should"
    # phrasing as user items. We verify the BACKEND PARSES the LLM's
    # is_user decisions correctly — not whether the model itself
    # interprets the phrasing (that's a prompt-engineering concern,
    # tracked by eval harness, not unit tests).
    classifier.llm = _llm_returning(
        _v2_response(
            [
                {"text": "Switch to a different vector DB", "assignee": None, "is_user": True, "due_date": None},
                {"text": "Update the launch announcement", "assignee": None, "is_user": True, "due_date": None},
            ]
        )
    )
    r = client.post(
        "/extract-goals",
        json={
            "text": "Standup: we should switch to a different vector DB. "
                    "Also you should update the launch announcement.",
            "user_name": "Alex",
        },
    )
    assert r.status_code == 200
    body = r.json()
    assert len(body["goals"]) == 2


# ---------------------------------------------------------------------------
# Date inference (v2) — verifies the `today` substitution + due_date
# pass-through. The actual relative-date arithmetic is the LLM's job;
# these tests pin down the wiring so a refactor doesn't silently drop
# either side.
# ---------------------------------------------------------------------------


def test_due_date_passes_through_when_well_formed(client):
    # "Finish recap by Friday", today=Monday 2026-05-11 → upcoming Friday
    # is 2026-05-15. We mock the LLM as if it resolved that correctly;
    # the test asserts the value reaches the response unchanged.
    classifier.llm = _llm_returning(
        _v2_response([
            {"text": "Finish recap", "assignee": "Alex", "is_user": True, "due_date": "2026-05-15"},
        ])
    )
    r = client.post(
        "/extract-goals",
        json={"text": "Finish recap by Friday", "user_name": "Alex"},
    )
    assert r.status_code == 200
    assert r.json()["all_items"][0]["due_date"] == "2026-05-15"


def test_explicit_iso_date_passes_through(client):
    classifier.llm = _llm_returning(
        _v2_response([
            {"text": "Send report", "assignee": "Alex", "is_user": True, "due_date": "2026-05-15"},
        ])
    )
    r = client.post(
        "/extract-goals",
        json={"text": "Send report May 15", "user_name": "Alex"},
    )
    assert r.json()["all_items"][0]["due_date"] == "2026-05-15"


def test_asap_normalises_to_null(client):
    # The LLM might emit "ASAP" as a literal due_date string when it
    # can't resolve the phrasing. Backend normalises that (and other
    # known sentinels — see _coerce_date) to null so the schema's
    # YYYY-MM-DD pattern doesn't reject the response.
    classifier.llm = _llm_returning(
        _v2_response([
            {"text": "Send report", "assignee": "Alex", "is_user": True, "due_date": "ASAP"},
        ])
    )
    r = client.post(
        "/extract-goals",
        json={"text": "Send report ASAP", "user_name": "Alex"},
    )
    assert r.status_code == 200
    assert r.json()["all_items"][0]["due_date"] is None


def test_no_date_at_all_yields_null(client):
    classifier.llm = _llm_returning(
        _v2_response([
            {"text": "Review PR #482", "assignee": "Alex", "is_user": True, "due_date": None},
        ])
    )
    r = client.post(
        "/extract-goals",
        json={"text": "Review PR #482", "user_name": "Alex"},
    )
    assert r.json()["all_items"][0]["due_date"] is None


def test_eom_resolves_via_today_substitution(client):
    # "EOM" + today=2026-05-08 → 2026-05-31 (last day of May). Same
    # mocking pattern: LLM returns the resolved date, backend passes
    # it through.
    classifier.llm = _llm_returning(
        _v2_response([
            {"text": "Quarterly metrics deck", "assignee": "Alex", "is_user": True, "due_date": "2026-05-31"},
        ])
    )
    r = client.post(
        "/extract-goals",
        json={"text": "Quarterly metrics deck due EOM", "user_name": "Alex"},
    )
    assert r.json()["all_items"][0]["due_date"] == "2026-05-31"


def test_today_is_substituted_into_v2_prompt(client):
    # Substitution is a backend concern; the LLM never sees an
    # unsubstituted $today. We capture the prompt the LLM was called
    # with and assert today's date appears.
    import datetime as _dt

    classifier.llm = _llm_returning(_v2_response([]))
    r = client.post(
        "/extract-goals",
        json={"text": "anything over ten characters", "user_name": "Alex"},
    )
    assert r.status_code == 200
    today_iso = _dt.date.today().isoformat()
    rendered_prompt = classifier.llm.generate.call_args[0][0]
    assert today_iso in rendered_prompt
    assert "Alex" in rendered_prompt
