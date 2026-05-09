"""Wiring tests for the LLM-generated nudge field on /predict.

Layer 1 (the popup's notification rendering) is out of scope here — this
file proves the field flows correctly from the LLM JSON through the
parser, the response model, and the user_profile pass-through.

Tone-quality is validated by spot-checking the LLM output against keyword
hints, not by asserting exact strings (the LLM has temperature). The
contract is "non-empty for UNPRODUCTIVE, null otherwise" — we lean on
that.
"""

from pathlib import Path
from string import Template
from unittest.mock import MagicMock, patch

import pytest
from fastapi.testclient import TestClient

from app.llm.base import LLMResponse
from app.main import app
from app.model import classifier


# Force the v3 (with-nudge) prompt for this whole module regardless of the
# local .env override. The classifier holds the rendered template in
# `self.template` so we just swap that.
_V3_PROMPT = (
    Path(__file__).resolve().parent.parent
    / "prompts"
    / "classify_v3_with_nudge.txt"
).read_text()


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
    # Override whatever prompt classifier.load() picked up — this module
    # tests v3 nudge wiring specifically.
    classifier.template = Template(_V3_PROMPT)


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


def _post(client, *, classification="UNPRODUCTIVE", nudge="default", profile=None,
          goals=None):
    """Helper that mocks the LLM to return the requested classification + nudge.

    Pass nudge="default" to get a tone-appropriate fake nudge; pass nudge=None
    to assert the parser strips it; pass any string to override.
    """
    if nudge == "default":
        nudge_str = "Hey there, get back to work."
    else:
        nudge_str = nudge

    nudge_json = "null" if nudge_str is None else f'"{nudge_str}"'
    raw = (
        '{"classification":"' + classification + '",'
        '"matched_goal":null,"confidence":0.9,'
        '"reason":"r","is_essential":false,'
        '"nudge":' + nudge_json + "}"
    )
    classifier.llm = _llm_returning(raw)

    body = {
        "url": "https://www.tiktok.com/x",
        "page_title": "Distraction",
        "goals": goals or ["finish ML midterm"],
    }
    if profile is not None:
        body["user_profile"] = profile
    return client.post("/predict", json=body)


# ---------------------------------------------------------------------------
# 1. UNPRODUCTIVE + profile → nudge surfaces unchanged
# ---------------------------------------------------------------------------


def test_unproductive_returns_nudge(predict_client):
    r = _post(
        predict_client,
        classification="UNPRODUCTIVE",
        nudge="Hey Alex, looks like you've drifted from the ML midterm. Save this for later?",
        profile={"name": "Alex", "tone": "gentle"},
    )
    assert r.status_code == 200
    body = r.json()
    assert body["classification"] == "UNPRODUCTIVE"
    assert body["nudge"]
    assert "Alex" in body["nudge"]


# ---------------------------------------------------------------------------
# 2. PRODUCTIVE → nudge stripped to None even if the LLM produced one
# ---------------------------------------------------------------------------


def test_productive_strips_nudge_even_if_llm_returns_one(predict_client):
    r = _post(
        predict_client,
        classification="PRODUCTIVE",
        nudge="this should be discarded",
        profile={"name": "Alex", "tone": "gentle"},
    )
    assert r.status_code == 200
    assert r.json()["nudge"] is None


# ---------------------------------------------------------------------------
# 3. NEUTRAL → nudge stripped to None even if the LLM produced one
# ---------------------------------------------------------------------------


def test_neutral_strips_nudge_even_if_llm_returns_one(predict_client):
    r = _post(
        predict_client,
        classification="NEUTRAL",
        nudge="this should also be discarded",
        profile={"name": "Alex", "tone": "gentle"},
    )
    assert r.status_code == 200
    assert r.json()["nudge"] is None


# ---------------------------------------------------------------------------
# 4. UNPRODUCTIVE but LLM returned null nudge → response has null
# ---------------------------------------------------------------------------


def test_unproductive_with_null_nudge_returns_null(predict_client):
    r = _post(
        predict_client,
        classification="UNPRODUCTIVE",
        nudge=None,
    )
    assert r.status_code == 200
    assert r.json()["nudge"] is None


# ---------------------------------------------------------------------------
# 5. UNPRODUCTIVE + LLM omits the field → response has null (graceful)
# ---------------------------------------------------------------------------


def test_unproductive_with_omitted_nudge_returns_null(predict_client):
    classifier.llm = _llm_returning(
        '{"classification":"UNPRODUCTIVE","matched_goal":null,"confidence":0.9,'
        '"reason":"r","is_essential":false}'
    )
    r = predict_client.post(
        "/predict",
        json={
            "url": "https://x.com",
            "page_title": "t",
            "goals": ["g"],
        },
    )
    assert r.status_code == 200
    assert r.json()["nudge"] is None


# ---------------------------------------------------------------------------
# 6. Missing user_profile → no error, defaults applied (LLM still called)
# ---------------------------------------------------------------------------


def test_missing_user_profile_works(predict_client):
    """Backend defaults to "you" + gentle when the request omits the block.
    The mock LLM doesn't actually use the placeholders, but the request
    must not 422 and must return a complete response."""
    r = _post(
        predict_client,
        classification="UNPRODUCTIVE",
        nudge="Hey you, save this for later?",
        profile=None,
    )
    assert r.status_code == 200
    body = r.json()
    assert body["classification"] == "UNPRODUCTIVE"
    assert body["nudge"]


# ---------------------------------------------------------------------------
# 7. Tone enforcement — backend doesn't enforce content, but it does pass
# tone through the prompt template. Smoke-check by inspecting the rendered
# prompt.
# ---------------------------------------------------------------------------


def test_user_profile_tone_appears_in_rendered_prompt(predict_client):
    """The prompt template substitutes $user_name and $tone — verify the
    rendered prompt contains both so the LLM has the tone to follow.

    We assert on the prompt rather than the response because the test is
    about the request side, not the parser. Using a unique tone-marker
    ("direct") and a unique name ("Quincy123") that isn't in the prompt
    boilerplate so the assertion only fires on substitution.
    """
    captured = {}
    fake = MagicMock()
    fake.is_available.return_value = True

    def fake_generate(prompt, **kw):
        captured["prompt"] = prompt
        return LLMResponse(
            text='{"classification":"UNPRODUCTIVE","matched_goal":null,'
                 '"confidence":0.9,"reason":"r","is_essential":false,'
                 '"nudge":"Quincy123, off-track."}',
            model="m",
            latency_ms=1.0,
        )

    fake.generate.side_effect = fake_generate
    classifier.llm = fake

    predict_client.post(
        "/predict",
        json={
            "url": "https://x.com",
            "page_title": "t",
            "goals": ["finish midterm"],
            "user_profile": {"name": "Quincy123", "tone": "direct"},
        },
    )
    rendered = captured.get("prompt", "")
    # Quincy123 is unique — only appears via $user_name substitution, not
    # in any of the prompt's static example text.
    assert "Quincy123" in rendered
    # `direct` appears in the prompt's instructions block too, but the
    # explicit "Preferred tone:" header line is unique to the substitution.
    assert "Preferred tone: direct" in rendered


# ---------------------------------------------------------------------------
# 8. Long nudge gets truncated to 300 chars
# ---------------------------------------------------------------------------


def test_long_nudge_truncated(predict_client):
    long_nudge = "Hey Alex " + ("blah " * 200)
    assert len(long_nudge) > 300
    r = _post(
        predict_client,
        classification="UNPRODUCTIVE",
        nudge=long_nudge,
        profile={"name": "Alex", "tone": "gentle"},
    )
    assert r.status_code == 200
    assert len(r.json()["nudge"]) <= 300


# ---------------------------------------------------------------------------
# 9. Invalid tone in request → 422 (pydantic Literal validation)
# ---------------------------------------------------------------------------


def test_invalid_tone_rejected(predict_client):
    r = predict_client.post(
        "/predict",
        json={
            "url": "https://x.com",
            "page_title": "t",
            "goals": ["g"],
            "user_profile": {"name": "Alex", "tone": "shouty"},
        },
    )
    assert r.status_code == 422
