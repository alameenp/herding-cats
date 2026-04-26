from unittest.mock import MagicMock, patch

import pytest

from app.llm.base import LLMResponse
from app.llm.openai import OpenAIProvider


def _fake_completion(text: str):
    resp = MagicMock()
    resp.choices = [MagicMock(message=MagicMock(content=text))]
    resp.usage = MagicMock(prompt_tokens=11, completion_tokens=22)
    return resp


def test_missing_api_key_raises_on_construction():
    with patch("app.llm.openai.settings.OPENAI_API_KEY", ""):
        with pytest.raises(RuntimeError, match="OPENAI_API_KEY"):
            OpenAIProvider()


def test_generate_returns_llm_response():
    fake_client = MagicMock()
    fake_client.chat.completions.create.return_value = _fake_completion('{"hello":"world"}')
    with patch("app.llm.openai.openai.OpenAI", return_value=fake_client):
        prov = OpenAIProvider(api_key="sk-test", model="gpt-test")
        resp = prov.generate("hi")
    assert isinstance(resp, LLMResponse)
    assert resp.text == '{"hello":"world"}'
    assert resp.model == "gpt-test"
    assert resp.latency_ms >= 0
    assert resp.usage == {"input_tokens": 11, "output_tokens": 22}


def test_generate_json_mode_sets_response_format():
    fake_client = MagicMock()
    fake_client.chat.completions.create.return_value = _fake_completion("{}")
    with patch("app.llm.openai.openai.OpenAI", return_value=fake_client):
        prov = OpenAIProvider(api_key="sk-test", model="gpt-test")
        prov.generate("hi", json_mode=True)
    kwargs = fake_client.chat.completions.create.call_args.kwargs
    assert kwargs["response_format"] == {"type": "json_object"}


def test_generate_json_mode_off_omits_response_format():
    fake_client = MagicMock()
    fake_client.chat.completions.create.return_value = _fake_completion("plain")
    with patch("app.llm.openai.openai.OpenAI", return_value=fake_client):
        prov = OpenAIProvider(api_key="sk-test", model="gpt-test")
        prov.generate("hi", json_mode=False)
    kwargs = fake_client.chat.completions.create.call_args.kwargs
    assert "response_format" not in kwargs


def test_is_available_caches_success_only():
    fake_client = MagicMock()
    with patch("app.llm.openai.openai.OpenAI", return_value=fake_client):
        prov = OpenAIProvider(api_key="sk-test")
        assert prov.is_available() is True
        assert prov.is_available() is True
    assert fake_client.models.list.call_count == 1


def test_is_available_failure_is_not_cached():
    fake_client = MagicMock()
    fake_client.models.list.side_effect = Exception("network")
    with patch("app.llm.openai.openai.OpenAI", return_value=fake_client):
        prov = OpenAIProvider(api_key="sk-test")
        assert prov.is_available() is False
        assert prov.is_available() is False
    # Each call must re-probe — failures must not be cached, otherwise a 1-second
    # blip locks the provider out for the full TTL.
    assert fake_client.models.list.call_count == 2


def test_is_available_recovers_after_failure():
    fake_client = MagicMock()
    fake_client.models.list.side_effect = [Exception("transient"), MagicMock()]
    with patch("app.llm.openai.openai.OpenAI", return_value=fake_client):
        prov = OpenAIProvider(api_key="sk-test")
        assert prov.is_available() is False
        assert prov.is_available() is True
    assert fake_client.models.list.call_count == 2
