import time
from unittest.mock import MagicMock, patch

import pytest

from app.llm.base import LLMResponse
from app.llm.factory import get_provider
from app.llm.gemini import GeminiProvider


def _fake_response(text: str, *, cached_content_token_count: int | None = None):
    resp = MagicMock()
    resp.text = text
    resp.usage_metadata = MagicMock(
        prompt_token_count=12,
        candidates_token_count=24,
        cached_content_token_count=cached_content_token_count,
    )
    return resp


def test_missing_api_key_raises_on_construction():
    with patch("app.llm.gemini.settings.GEMINI_API_KEY", ""):
        with pytest.raises(RuntimeError, match="GEMINI_API_KEY"):
            GeminiProvider()


def test_generate_returns_llm_response():
    fake_client = MagicMock()
    fake_client.models.generate_content.return_value = _fake_response('{"hello":"world"}')
    with patch("app.llm.gemini.genai.Client", return_value=fake_client):
        prov = GeminiProvider(api_key="g-test", model="gemini-test")
        resp = prov.generate("hi")
    assert isinstance(resp, LLMResponse)
    assert resp.text == '{"hello":"world"}'
    assert resp.model == "gemini-test"
    assert resp.latency_ms >= 0
    # cached_input_tokens is None for non-cached calls; the field is
    # present because every Gemini response surfaces it, cached or not.
    assert resp.usage == {
        "input_tokens": 12,
        "output_tokens": 24,
        "cached_input_tokens": None,
    }


def test_generate_passes_temperature_and_max_tokens_and_json_mode():
    fake_client = MagicMock()
    fake_client.models.generate_content.return_value = _fake_response("ok")
    with patch("app.llm.gemini.genai.Client", return_value=fake_client):
        prov = GeminiProvider(api_key="g-test", model="gemini-test")
        prov.generate("hi", temperature=0.7, max_tokens=256, json_mode=True)
    kwargs = fake_client.models.generate_content.call_args.kwargs
    assert kwargs["model"] == "gemini-test"
    assert kwargs["contents"] == "hi"
    cfg = kwargs["config"]
    assert cfg["temperature"] == 0.7
    assert cfg["max_output_tokens"] == 256
    assert cfg["response_mime_type"] == "application/json"


def test_generate_json_mode_off_omits_response_mime_type():
    fake_client = MagicMock()
    fake_client.models.generate_content.return_value = _fake_response("plain")
    with patch("app.llm.gemini.genai.Client", return_value=fake_client):
        prov = GeminiProvider(api_key="g-test")
        prov.generate("hi", json_mode=False)
    cfg = fake_client.models.generate_content.call_args.kwargs["config"]
    assert "response_mime_type" not in cfg


def test_generate_propagates_sdk_errors():
    fake_client = MagicMock()
    fake_client.models.generate_content.side_effect = RuntimeError("api error")
    with patch("app.llm.gemini.genai.Client", return_value=fake_client):
        prov = GeminiProvider(api_key="g-test")
        with pytest.raises(RuntimeError, match="api error"):
            prov.generate("hi")


def test_is_available_caches_success_only():
    fake_client = MagicMock()
    fake_client.models.list.return_value = iter([MagicMock()])
    with patch("app.llm.gemini.genai.Client", return_value=fake_client):
        prov = GeminiProvider(api_key="g-test")
        assert prov.is_available() is True
        # Refresh the iterator so `next(...)` keeps working on subsequent probes.
        fake_client.models.list.return_value = iter([MagicMock()])
        assert prov.is_available() is True
    # Second call within TTL hits the cache, not the SDK.
    assert fake_client.models.list.call_count == 1


def test_is_available_failure_is_not_cached():
    fake_client = MagicMock()
    fake_client.models.list.side_effect = RuntimeError("network")
    with patch("app.llm.gemini.genai.Client", return_value=fake_client):
        prov = GeminiProvider(api_key="g-test")
        assert prov.is_available() is False
        assert prov.is_available() is False
    # Each call re-probes the SDK because failure must not be cached.
    assert fake_client.models.list.call_count == 2


def test_is_available_recovers_after_failure():
    fake_client = MagicMock()
    fake_client.models.list.side_effect = [
        RuntimeError("transient"),
        iter([MagicMock()]),
    ]
    with patch("app.llm.gemini.genai.Client", return_value=fake_client):
        prov = GeminiProvider(api_key="g-test")
        assert prov.is_available() is False
        assert prov.is_available() is True
    assert fake_client.models.list.call_count == 2


def test_thinking_disabled_on_2_5_model_sets_thinking_budget_zero():
    fake_client = MagicMock()
    fake_client.models.generate_content.return_value = _fake_response("ok")
    with patch("app.llm.gemini.genai.Client", return_value=fake_client), patch(
        "app.llm.gemini.settings.GEMINI_DISABLE_THINKING", True
    ):
        prov = GeminiProvider(api_key="g-test", model="gemini-2.5-flash")
        prov.generate("hi")
    cfg = fake_client.models.generate_content.call_args.kwargs["config"]
    # The field has to land in the request, and the budget has to be
    # exactly 0 — any positive value lets the model spend output tokens
    # on reasoning, defeating the cost savings this flag exists for.
    assert cfg["thinking_config"] == {"thinking_budget": 0}


def test_thinking_flag_off_omits_thinking_config_even_on_2_5():
    fake_client = MagicMock()
    fake_client.models.generate_content.return_value = _fake_response("ok")
    with patch("app.llm.gemini.genai.Client", return_value=fake_client), patch(
        "app.llm.gemini.settings.GEMINI_DISABLE_THINKING", False
    ):
        prov = GeminiProvider(api_key="g-test", model="gemini-2.5-flash")
        prov.generate("hi")
    cfg = fake_client.models.generate_content.call_args.kwargs["config"]
    assert "thinking_config" not in cfg


def test_thinking_field_omitted_for_pre_2_5_models():
    fake_client = MagicMock()
    fake_client.models.generate_content.return_value = _fake_response("ok")
    # Even with the flag ON, older models that don't support
    # thinking_config would 400 if we sent it — guard against the
    # regression by exercising the substring match.
    for older in ("gemini-1.5-flash", "gemini-2.0-flash", "gemini-pro"):
        fake_client.models.generate_content.reset_mock()
        with patch("app.llm.gemini.genai.Client", return_value=fake_client), patch(
            "app.llm.gemini.settings.GEMINI_DISABLE_THINKING", True
        ):
            prov = GeminiProvider(api_key="g-test", model=older)
            prov.generate("hi")
        cfg = fake_client.models.generate_content.call_args.kwargs["config"]
        assert "thinking_config" not in cfg, f"thinking_config leaked into {older}"


def test_thinking_field_present_for_explicit_thinking_model_name():
    fake_client = MagicMock()
    fake_client.models.generate_content.return_value = _fake_response("ok")
    with patch("app.llm.gemini.genai.Client", return_value=fake_client), patch(
        "app.llm.gemini.settings.GEMINI_DISABLE_THINKING", True
    ):
        prov = GeminiProvider(api_key="g-test", model="gemini-2.0-flash-thinking-exp")
        prov.generate("hi")
    cfg = fake_client.models.generate_content.call_args.kwargs["config"]
    assert cfg["thinking_config"] == {"thinking_budget": 0}


def test_factory_returns_gemini_when_provider_is_gemini():
    with patch("app.llm.factory.settings.LLM_PROVIDER", "gemini"), patch(
        "app.llm.gemini.settings.GEMINI_API_KEY", "g-test"
    ), patch("app.llm.gemini.genai.Client", return_value=MagicMock()):
        prov = get_provider()
    assert isinstance(prov, GeminiProvider)


# ---------------------------------------------------------------------------
# Context caching — the load-bearing /predict cost optimisation. The first
# call into a fresh provider must create a cache, subsequent calls within
# the TTL must reuse it, a TTL expiry must rebuild, and a cache-create
# failure must fall back to inline prompts without dropping the request.
# ---------------------------------------------------------------------------

def _wire_gemini(api_key: str = "g-test", model: str = "gemini-2.5-flash"):
    """Build a GeminiProvider against a fully-mocked SDK client and return
    (provider, client). Helper to keep each test below tight.
    """
    fake_client = MagicMock()
    fake_client.models.generate_content.return_value = _fake_response("ok")
    fake_cache = MagicMock()
    fake_cache.name = "cachedContents/abc123"
    fake_client.caches.create.return_value = fake_cache
    with patch("app.llm.gemini.genai.Client", return_value=fake_client):
        prov = GeminiProvider(api_key=api_key, model=model)
    return prov, fake_client


def test_caching_creates_cache_on_first_call_with_prefix():
    prov, client = _wire_gemini()
    with patch("app.llm.gemini.settings.GEMINI_USE_CONTEXT_CACHING", True):
        prov.generate("suffix text", prompt_prefix="STATIC PREFIX")
    # Cache was created exactly once with the prefix as contents...
    client.caches.create.assert_called_once()
    create_kwargs = client.caches.create.call_args.kwargs
    assert create_kwargs["model"] == "gemini-2.5-flash"
    assert create_kwargs["config"]["contents"] == "STATIC PREFIX"
    # ...and the generate_content call passed cached_content + the suffix only.
    gc_kwargs = client.models.generate_content.call_args.kwargs
    assert gc_kwargs["contents"] == "suffix text"
    assert gc_kwargs["config"]["cached_content"] == "cachedContents/abc123"


def test_caching_reuses_existing_cache_within_ttl():
    prov, client = _wire_gemini()
    with patch("app.llm.gemini.settings.GEMINI_USE_CONTEXT_CACHING", True):
        prov.generate("first", prompt_prefix="STATIC PREFIX")
        prov.generate("second", prompt_prefix="STATIC PREFIX")
        prov.generate("third", prompt_prefix="STATIC PREFIX")
    # All three generate calls landed; only one cache was created.
    assert client.models.generate_content.call_count == 3
    assert client.caches.create.call_count == 1


def test_caching_rebuilds_when_ttl_expires():
    prov, client = _wire_gemini()
    # Drop the TTL to zero so the second call always falls through.
    prov._CONTEXT_CACHE_TTL_S = 0.0
    with patch("app.llm.gemini.settings.GEMINI_USE_CONTEXT_CACHING", True):
        prov.generate("first", prompt_prefix="STATIC PREFIX")
        # Advance monotonic time past the (zero) TTL — any sleep > 0
        # makes this deterministic; 0.001 keeps the test fast.
        time.sleep(0.001)
        prov.generate("second", prompt_prefix="STATIC PREFIX")
    assert client.caches.create.call_count == 2


def test_caching_rebuilds_when_prefix_changes():
    prov, client = _wire_gemini()
    with patch("app.llm.gemini.settings.GEMINI_USE_CONTEXT_CACHING", True):
        prov.generate("first", prompt_prefix="PREFIX ONE")
        prov.generate("second", prompt_prefix="PREFIX TWO")
    # Different prefixes → different cache fingerprints → two creates.
    assert client.caches.create.call_count == 2


def test_caching_falls_back_to_inline_on_create_failure():
    prov, client = _wire_gemini()
    client.caches.create.side_effect = RuntimeError("prefix too short")
    with patch("app.llm.gemini.settings.GEMINI_USE_CONTEXT_CACHING", True):
        prov.generate("suffix", prompt_prefix="STATIC PREFIX")
    # When create raises, we MUST still issue the generate call, with
    # the prefix concatenated back so the model sees the full prompt.
    client.models.generate_content.assert_called_once()
    gc_kwargs = client.models.generate_content.call_args.kwargs
    assert gc_kwargs["contents"] == "STATIC PREFIXsuffix"
    assert "cached_content" not in gc_kwargs["config"]


def test_caching_disabled_via_kill_switch_skips_cache_entirely():
    prov, client = _wire_gemini()
    with patch("app.llm.gemini.settings.GEMINI_USE_CONTEXT_CACHING", False):
        prov.generate("suffix", prompt_prefix="STATIC PREFIX")
    client.caches.create.assert_not_called()
    # When caching is off, we send the full concatenated prompt — the
    # caller passes suffix-only to the provider, so the provider must
    # restitch the prefix. (This mirrors the failure-fallback path.)
    gc_kwargs = client.models.generate_content.call_args.kwargs
    assert gc_kwargs["contents"] == "STATIC PREFIXsuffix"


def test_caching_skipped_when_prefix_is_none():
    prov, client = _wire_gemini()
    with patch("app.llm.gemini.settings.GEMINI_USE_CONTEXT_CACHING", True):
        prov.generate("just an inline prompt")
    client.caches.create.assert_not_called()
    gc_kwargs = client.models.generate_content.call_args.kwargs
    assert gc_kwargs["contents"] == "just an inline prompt"
    assert "cached_content" not in gc_kwargs["config"]


def test_usage_surfaces_cached_input_tokens():
    prov, client = _wire_gemini()
    client.models.generate_content.return_value = _fake_response(
        "ok", cached_content_token_count=1100
    )
    with patch("app.llm.gemini.settings.GEMINI_USE_CONTEXT_CACHING", True):
        resp = prov.generate("suffix", prompt_prefix="STATIC PREFIX")
    assert resp.usage is not None
    assert resp.usage["cached_input_tokens"] == 1100
    assert resp.usage["input_tokens"] == 12


# ---------------------------------------------------------------------------
# /predict-specific model override — Flash-Lite for classification, Flash
# stays for /summary and /extract-goals.
# ---------------------------------------------------------------------------

def test_predict_flag_picks_up_predict_model_override():
    with patch("app.llm.gemini.settings.GEMINI_API_KEY", "g-test"), patch(
        "app.llm.gemini.settings.GEMINI_MODEL", "gemini-2.5-flash"
    ), patch(
        "app.llm.gemini.settings.GEMINI_MODEL_PREDICT", "gemini-2.5-flash-lite"
    ), patch("app.llm.gemini.genai.Client", return_value=MagicMock()):
        predict_prov = GeminiProvider(predict=True)
        default_prov = GeminiProvider(predict=False)
    # Classification path swaps in the cheaper model; summary/extract
    # paths stay on the default.
    assert predict_prov.model == "gemini-2.5-flash-lite"
    assert default_prov.model == "gemini-2.5-flash"


def test_predict_flag_no_override_falls_back_to_default_model():
    with patch("app.llm.gemini.settings.GEMINI_API_KEY", "g-test"), patch(
        "app.llm.gemini.settings.GEMINI_MODEL", "gemini-2.5-flash"
    ), patch(
        "app.llm.gemini.settings.GEMINI_MODEL_PREDICT", ""
    ), patch("app.llm.gemini.genai.Client", return_value=MagicMock()):
        prov = GeminiProvider(predict=True)
    # Empty override = no swap. Production with eval gate #2 unresolved
    # ships this way.
    assert prov.model == "gemini-2.5-flash"


def test_explicit_model_kwarg_wins_over_predict_override():
    with patch("app.llm.gemini.settings.GEMINI_API_KEY", "g-test"), patch(
        "app.llm.gemini.settings.GEMINI_MODEL_PREDICT", "gemini-2.5-flash-lite"
    ), patch("app.llm.gemini.genai.Client", return_value=MagicMock()):
        prov = GeminiProvider(predict=True, model="explicit-model")
    # Tests inject `model=` directly and must not have the override
    # silently steal it back.
    assert prov.model == "explicit-model"


def test_factory_predict_flag_threads_through_to_gemini():
    with patch("app.llm.factory.settings.LLM_PROVIDER", "gemini"), patch(
        "app.llm.gemini.settings.GEMINI_API_KEY", "g-test"
    ), patch(
        "app.llm.gemini.settings.GEMINI_MODEL", "gemini-2.5-flash"
    ), patch(
        "app.llm.gemini.settings.GEMINI_MODEL_PREDICT", "gemini-2.5-flash-lite"
    ), patch("app.llm.gemini.genai.Client", return_value=MagicMock()):
        prov = get_provider(predict=True)
    assert prov.model == "gemini-2.5-flash-lite"
