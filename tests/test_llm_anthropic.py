from unittest.mock import MagicMock, patch

import pytest

from app.llm.anthropic import AnthropicProvider
from app.llm.base import LLMResponse


def _fake_message(text: str):
    msg = MagicMock()
    msg.content = [MagicMock(text=text)]
    msg.usage = MagicMock(input_tokens=10, output_tokens=20)
    return msg


def test_missing_api_key_raises_on_construction():
    with patch("app.llm.anthropic.settings.ANTHROPIC_API_KEY", ""):
        with pytest.raises(RuntimeError, match="ANTHROPIC_API_KEY"):
            AnthropicProvider()


def test_generate_returns_llm_response():
    fake_client = MagicMock()
    fake_client.messages.create.return_value = _fake_message('{"hello":"world"}')
    with patch("app.llm.anthropic.anthropic.Anthropic", return_value=fake_client):
        prov = AnthropicProvider(api_key="sk-test", model="claude-test")
        resp = prov.generate("hi")
    assert isinstance(resp, LLMResponse)
    assert resp.text == '{"hello":"world"}'
    assert resp.model == "claude-test"
    assert resp.latency_ms >= 0
    assert resp.usage == {"input_tokens": 10, "output_tokens": 20}


def test_generate_passes_temperature_and_max_tokens():
    fake_client = MagicMock()
    fake_client.messages.create.return_value = _fake_message("ok")
    with patch("app.llm.anthropic.anthropic.Anthropic", return_value=fake_client):
        prov = AnthropicProvider(api_key="sk-test", model="claude-test")
        prov.generate("hi", temperature=0.7, max_tokens=256)
    kwargs = fake_client.messages.create.call_args.kwargs
    assert kwargs["temperature"] == 0.7
    assert kwargs["max_tokens"] == 256
    assert kwargs["model"] == "claude-test"


def test_is_available_caches_success_only():
    fake_client = MagicMock()
    with patch("app.llm.anthropic.anthropic.Anthropic", return_value=fake_client):
        prov = AnthropicProvider(api_key="sk-test")
        assert prov.is_available() is True
        assert prov.is_available() is True
    # second call within 30s should not hit the SDK again
    assert fake_client.models.list.call_count == 1


def test_is_available_failure_is_not_cached():
    fake_client = MagicMock()
    fake_client.models.list.side_effect = Exception("network")
    with patch("app.llm.anthropic.anthropic.Anthropic", return_value=fake_client):
        prov = AnthropicProvider(api_key="sk-test")
        assert prov.is_available() is False
        assert prov.is_available() is False
    # Each call must re-probe — failures must not be cached, otherwise a 1-second
    # blip locks the provider out for the full TTL.
    assert fake_client.models.list.call_count == 2


def test_is_available_recovers_after_failure():
    fake_client = MagicMock()
    fake_client.models.list.side_effect = [Exception("transient"), MagicMock()]
    with patch("app.llm.anthropic.anthropic.Anthropic", return_value=fake_client):
        prov = AnthropicProvider(api_key="sk-test")
        assert prov.is_available() is False
        assert prov.is_available() is True
    assert fake_client.models.list.call_count == 2
