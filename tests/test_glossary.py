"""Tests for /glossary/generate — schema validation, abuse posture,
LLM-down handling, and the MLflow privacy contract (term + context
text never leave the worker)."""

from unittest.mock import MagicMock, patch

import pytest
from fastapi.testclient import TestClient

from app import abuse, glossary
from app.llm.base import LLMResponse
from app.main import app
from app.model import classifier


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
    glossary.reset_for_tests()
    abuse.reset_for_tests()
    yield
    glossary.reset_for_tests()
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


def test_empty_term_is_422(client):
    r = client.post("/glossary/generate", json={"term": "", "context": "x"})
    assert r.status_code == 422


def test_term_above_100_chars_is_422(client):
    r = client.post("/glossary/generate", json={"term": "x" * 101})
    assert r.status_code == 422


def test_context_above_1000_chars_is_422(client):
    r = client.post(
        "/glossary/generate",
        json={"term": "FIR", "context": "x" * 1001},
    )
    assert r.status_code == 422


# ---------------------------------------------------------------------------
# Happy path
# ---------------------------------------------------------------------------


def test_happy_path_returns_validated_response(client):
    classifier.llm = _llm_returning(
        '{"term": "FIR", "definition": "Finite Impulse Response — a digital '
        'filter type used in signal processing.", "example": "We used a 64-tap '
        'FIR filter.", "synonyms": ["finite impulse response filter", "fir filter"]}'
    )
    r = client.post(
        "/glossary/generate",
        json={
            "term": "FIR",
            "context": "Use a FIR filter for the low-pass stage.",
            "url": "https://example.com/dsp",
            "page_title": "DSP basics",
            "goals": ["Finish ML midterm"],
        },
    )
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["term"] == "FIR"
    assert body["definition"].startswith("Finite Impulse Response")
    assert body["example"] == "We used a 64-tap FIR filter."
    assert body["synonyms"] == ["finite impulse response filter", "fir filter"]


def test_user_term_is_echoed_verbatim_not_what_llm_returns(client):
    # The LLM helpfully "corrects" the term — we should keep what the
    # user typed so the popup doesn't surprise them by renaming their
    # entry to whatever the model decided.
    classifier.llm = _llm_returning(
        '{"term": "Finite Impulse Response", "definition": "...", "example": null, "synonyms": []}'
    )
    r = client.post("/glossary/generate", json={"term": "FIR", "context": "x"})
    assert r.status_code == 200
    assert r.json()["term"] == "FIR"


def test_unparseable_response_returns_empty_definition_not_500(client):
    classifier.llm = _llm_returning("not even close to JSON")
    r = client.post("/glossary/generate", json={"term": "FIR", "context": "x"})
    assert r.status_code == 200
    body = r.json()
    assert body["term"] == "FIR"
    assert body["definition"] == ""
    assert body["synonyms"] == []


def test_synonyms_capped_at_three_and_deduped(client):
    classifier.llm = _llm_returning(
        '{"term": "FIR", "definition": "d", "example": null, '
        '"synonyms": ["a", "A", "b", "c", "d", "e"]}'
    )
    r = client.post("/glossary/generate", json={"term": "FIR", "context": "x"})
    assert r.status_code == 200
    # Dedupe is case-insensitive, cap is 3.
    assert r.json()["synonyms"] == ["a", "b", "c"]


# ---------------------------------------------------------------------------
# Failure modes
# ---------------------------------------------------------------------------


def test_llm_unavailable_returns_503_and_does_not_burn_budget(client, monkeypatch):
    monkeypatch.setattr("app.main.settings.LLM_PROVIDER", "anthropic")
    classifier.llm.generate.side_effect = ConnectionError("simulated outage")
    classifier.llm.is_available.return_value = True

    budget_before = abuse.current_budget_usd()
    r = client.post("/glossary/generate", json={"term": "FIR", "context": "x"})
    assert r.status_code == 503
    assert "LLM unavailable" in r.json()["detail"]
    assert abuse.current_budget_usd() == budget_before


def test_quota_blocks_at_limit(client, monkeypatch):
    monkeypatch.setattr("app.main.settings.DAILY_QUOTA_PER_IP", 2)
    classifier.llm = _llm_returning(
        '{"term": "FIR", "definition": "d", "example": null, "synonyms": []}'
    )
    body = {"term": "FIR", "context": "x"}
    assert client.post("/glossary/generate", json=body).status_code == 200
    assert client.post("/glossary/generate", json=body).status_code == 200
    r = client.post("/glossary/generate", json=body)
    assert r.status_code == 429
    assert "daily quota exceeded" in r.json()["detail"]


def test_byo_key_bypasses_quota(client, monkeypatch):
    monkeypatch.setattr("app.main.settings.DAILY_QUOTA_PER_IP", 1)
    classifier.llm = _llm_returning(
        '{"term": "FIR", "definition": "d", "example": null, "synonyms": []}'
    )
    body = {"term": "FIR", "context": "x"}
    headers = {"X-User-API-Key": "sk-mine"}
    for _ in range(5):
        r = client.post("/glossary/generate", json=body, headers=headers)
        assert r.status_code == 200, r.text


# ---------------------------------------------------------------------------
# MLflow privacy contract — counts + latency only, NEVER the term text
# or the definition. This is the test the spec specifically asks for.
# ---------------------------------------------------------------------------


def test_mlflow_logging_omits_term_and_context_text(client, monkeypatch):
    classifier.llm = _llm_returning(
        '{"term": "FIR", "definition": "Finite Impulse Response is a filter type.", '
        '"example": "We used a 64-tap FIR filter.", "synonyms": ["fir filter"]}'
    )

    seen_calls: list[dict] = []

    def fake_log(**kwargs):
        seen_calls.append(kwargs)

    monkeypatch.setattr(
        "app.mlflow_logger.log_glossary_generate", fake_log
    )
    # BackgroundTasks runs synchronously under TestClient, so by the
    # time the request returns the logger has already fired.
    r = client.post(
        "/glossary/generate",
        json={
            "term": "FIR",
            "context": "Use a FIR filter for the low-pass stage.",
            "url": "https://example.com/dsp",
            "page_title": "DSP basics",
            "goals": ["Finish ML midterm"],
        },
    )
    assert r.status_code == 200
    assert len(seen_calls) == 1
    call = seen_calls[0]

    # Allowed keys: lengths + counts + a bool + latency.
    assert set(call.keys()) == {
        "term_len",
        "context_len",
        "n_goals",
        "defined",
        "synonyms_count",
        "latency_ms",
    }
    # Each value must be primitive (no leaked strings).
    for k, v in call.items():
        assert isinstance(v, (int, float, bool)), f"unexpected type for {k}: {type(v)}"

    # Defensive: search every value for substrings of the input we'd
    # never want to leak. None should match.
    flat_repr = " ".join(repr(v) for v in call.values())
    assert "FIR" not in flat_repr
    assert "Use a FIR filter" not in flat_repr
    assert "Finite Impulse Response" not in flat_repr
    assert "example.com" not in flat_repr


# ---------------------------------------------------------------------------
# Disambiguation — the user-supplied context flows through to the LLM
# prompt verbatim, so two requests for the same term with different
# contexts produce different prompts (and therefore can produce
# different definitions). The LLM is mocked; we're testing the
# plumbing, not the model.
# ---------------------------------------------------------------------------


def test_context_flows_through_to_prompt(client):
    """Two calls for "FIR" with technical vs legal contexts should send
    two distinct prompts to the LLM, each containing the user's
    context substring. Without this guarantee, the disambiguation
    feature is just UI theatre."""
    classifier.llm = _llm_returning(
        '{"term": "FIR", "definition": "...", "example": null, "synonyms": []}'
    )

    technical_ctx = (
        "When designing a digital filter you can pick FIR or IIR architectures."
    )
    legal_ctx = (
        "The complainant filed an FIR at the local police station within 48 hours."
    )

    r1 = client.post(
        "/glossary/generate",
        json={"term": "FIR", "context": technical_ctx},
    )
    assert r1.status_code == 200, r1.text

    r2 = client.post(
        "/glossary/generate",
        json={"term": "FIR", "context": legal_ctx},
    )
    assert r2.status_code == 200, r2.text

    # Two LLM calls were made.
    assert classifier.llm.generate.call_count == 2
    prompts = [
        c.args[0] if c.args else c.kwargs.get("prompt", "")
        for c in classifier.llm.generate.call_args_list
    ]
    # Each call's prompt contains its own context verbatim.
    assert technical_ctx in prompts[0]
    assert legal_ctx in prompts[1]
    # Cross-check: neither prompt accidentally leaked the other's
    # context. This is the actual disambiguation guarantee — the
    # LLM is seeing only the user's chosen disambiguation signal.
    assert legal_ctx not in prompts[0]
    assert technical_ctx not in prompts[1]


def test_empty_context_falls_back_to_placeholder_in_prompt(client):
    """Per app/glossary.py, an empty context renders as
    "(no surrounding context provided)" in the prompt so the LLM
    sees an explicit signal rather than a literal blank slot. Keeps
    the disambiguation rules in the prompt readable."""
    classifier.llm = _llm_returning(
        '{"term": "FIR", "definition": "...", "example": null, "synonyms": []}'
    )

    r = client.post("/glossary/generate", json={"term": "FIR", "context": ""})
    assert r.status_code == 200

    prompt = classifier.llm.generate.call_args.args[0]
    assert "(no surrounding context provided)" in prompt
