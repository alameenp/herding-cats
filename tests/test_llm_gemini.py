from unittest.mock import MagicMock, patch

import pytest

from app.llm.base import LLMResponse
from app.llm.factory import get_provider
from app.llm.gemini import GeminiProvider


def _fake_response(text: str):
    resp = MagicMock()
    resp.text = text
    resp.usage_metadata = MagicMock(prompt_token_count=12, candidates_token_count=24)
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
    assert resp.usage == {"input_tokens": 12, "output_tokens": 24}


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


def test_factory_returns_gemini_when_provider_is_gemini():
    with patch("app.llm.factory.settings.LLM_PROVIDER", "gemini"), patch(
        "app.llm.gemini.settings.GEMINI_API_KEY", "g-test"
    ), patch("app.llm.gemini.genai.Client", return_value=MagicMock()):
        prov = get_provider()
    assert isinstance(prov, GeminiProvider)
