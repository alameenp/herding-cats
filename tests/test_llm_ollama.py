from unittest.mock import MagicMock, patch

import pytest
import requests

from app.llm.base import LLMResponse
from app.llm.ollama import OllamaProvider


def test_is_available_returns_true_on_200():
    with patch("app.llm.ollama.requests.get") as g:
        g.return_value.status_code = 200
        assert OllamaProvider().is_available() is True


def test_is_available_returns_false_on_500():
    with patch("app.llm.ollama.requests.get") as g:
        g.return_value.status_code = 500
        assert OllamaProvider().is_available() is False


def test_is_available_returns_false_on_connection_error():
    with patch("app.llm.ollama.requests.get", side_effect=requests.ConnectionError):
        assert OllamaProvider().is_available() is False


def test_is_available_returns_false_on_timeout():
    with patch("app.llm.ollama.requests.get", side_effect=requests.Timeout):
        assert OllamaProvider().is_available() is False


def test_generate_returns_llm_response():
    mock = MagicMock()
    mock.json.return_value = {"response": "hello"}
    mock.raise_for_status.return_value = None
    with patch("app.llm.ollama.requests.post", return_value=mock):
        resp = OllamaProvider(model="m").generate("prompt")
    assert isinstance(resp, LLMResponse)
    assert resp.text == "hello"
    assert resp.model == "m"
    assert resp.latency_ms >= 0


def test_generate_raises_on_http_error():
    mock = MagicMock()
    mock.raise_for_status.side_effect = requests.HTTPError()
    with patch("app.llm.ollama.requests.post", return_value=mock):
        with pytest.raises(requests.HTTPError):
            OllamaProvider().generate("prompt")


def test_generate_uses_constructor_model():
    mock = MagicMock()
    mock.json.return_value = {"response": "x"}
    mock.raise_for_status.return_value = None
    with patch("app.llm.ollama.requests.post", return_value=mock) as post:
        OllamaProvider(model="mistral").generate("p")
        kwargs = post.call_args.kwargs
        assert kwargs["json"]["model"] == "mistral"


def test_generate_json_mode_sets_format():
    mock = MagicMock()
    mock.json.return_value = {"response": "x"}
    mock.raise_for_status.return_value = None
    with patch("app.llm.ollama.requests.post", return_value=mock) as post:
        OllamaProvider().generate("p", json_mode=True)
        assert post.call_args.kwargs["json"]["format"] == "json"


def test_generate_json_mode_off_omits_format():
    mock = MagicMock()
    mock.json.return_value = {"response": "x"}
    mock.raise_for_status.return_value = None
    with patch("app.llm.ollama.requests.post", return_value=mock) as post:
        OllamaProvider().generate("p", json_mode=False)
        assert "format" not in post.call_args.kwargs["json"]
