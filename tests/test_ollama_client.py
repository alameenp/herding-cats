import pytest
import requests
from unittest.mock import MagicMock, patch

from app import ollama_client


def test_is_available_returns_true_on_200():
    with patch("app.ollama_client.requests.get") as g:
        g.return_value.status_code = 200
        assert ollama_client.is_available() is True


def test_is_available_returns_false_on_500():
    with patch("app.ollama_client.requests.get") as g:
        g.return_value.status_code = 500
        assert ollama_client.is_available() is False


def test_is_available_returns_false_on_connection_error():
    with patch("app.ollama_client.requests.get", side_effect=requests.ConnectionError):
        assert ollama_client.is_available() is False


def test_is_available_returns_false_on_timeout():
    with patch("app.ollama_client.requests.get", side_effect=requests.Timeout):
        assert ollama_client.is_available() is False


def test_generate_returns_response_field():
    mock = MagicMock()
    mock.json.return_value = {"response": "hello"}
    mock.raise_for_status.return_value = None
    with patch("app.ollama_client.requests.post", return_value=mock):
        assert ollama_client.generate("prompt") == "hello"


def test_generate_raises_on_http_error():
    mock = MagicMock()
    mock.raise_for_status.side_effect = requests.HTTPError()
    with patch("app.ollama_client.requests.post", return_value=mock):
        with pytest.raises(requests.HTTPError):
            ollama_client.generate("prompt")


def test_generate_overrides_model_name():
    mock = MagicMock()
    mock.json.return_value = {"response": "x"}
    mock.raise_for_status.return_value = None
    with patch("app.ollama_client.requests.post", return_value=mock) as post:
        ollama_client.generate("p", model="mistral")
        kwargs = post.call_args.kwargs
        assert kwargs["json"]["model"] == "mistral"
