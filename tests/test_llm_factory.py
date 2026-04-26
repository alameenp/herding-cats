from unittest.mock import MagicMock, patch

import pytest

from app.llm.anthropic import AnthropicProvider
from app.llm.factory import get_provider
from app.llm.gemini import GeminiProvider
from app.llm.ollama import OllamaProvider
from app.llm.openai import OpenAIProvider


def test_factory_returns_ollama_by_default():
    with patch("app.llm.factory.settings.LLM_PROVIDER", "ollama"):
        prov = get_provider()
    assert isinstance(prov, OllamaProvider)


def test_factory_explicit_name_overrides_settings():
    with patch("app.llm.factory.settings.LLM_PROVIDER", "anthropic"):
        prov = get_provider("ollama")
    assert isinstance(prov, OllamaProvider)


def test_factory_unknown_provider_raises():
    with patch("app.llm.factory.settings.LLM_PROVIDER", "mistral-cloud"):
        with pytest.raises(ValueError, match="unknown LLM_PROVIDER"):
            get_provider()


def test_factory_anthropic_missing_key_raises_at_construction():
    with patch("app.llm.factory.settings.LLM_PROVIDER", "anthropic"), patch(
        "app.llm.anthropic.settings.ANTHROPIC_API_KEY", ""
    ):
        with pytest.raises(RuntimeError, match="ANTHROPIC_API_KEY"):
            get_provider()


def test_factory_openai_missing_key_raises_at_construction():
    with patch("app.llm.factory.settings.LLM_PROVIDER", "openai"), patch(
        "app.llm.openai.settings.OPENAI_API_KEY", ""
    ):
        with pytest.raises(RuntimeError, match="OPENAI_API_KEY"):
            get_provider()


def test_factory_gemini_missing_key_raises_at_construction():
    with patch("app.llm.factory.settings.LLM_PROVIDER", "gemini"), patch(
        "app.llm.gemini.settings.GEMINI_API_KEY", ""
    ):
        with pytest.raises(RuntimeError, match="GEMINI_API_KEY"):
            get_provider()


@pytest.mark.parametrize(
    "name,cls",
    [
        ("ollama", OllamaProvider),
        ("anthropic", AnthropicProvider),
        ("openai", OpenAIProvider),
        ("gemini", GeminiProvider),
    ],
)
def test_factory_matrix(name, cls):
    """For every supported provider name, the factory returns an instance of
    the right class — no real API calls."""
    with patch("app.llm.factory.settings.LLM_PROVIDER", name), patch(
        "app.llm.anthropic.settings.ANTHROPIC_API_KEY", "k"
    ), patch("app.llm.openai.settings.OPENAI_API_KEY", "k"), patch(
        "app.llm.gemini.settings.GEMINI_API_KEY", "k"
    ), patch("app.llm.anthropic.anthropic.Anthropic", return_value=MagicMock()), patch(
        "app.llm.openai.openai.OpenAI", return_value=MagicMock()
    ), patch("app.llm.gemini.genai.Client", return_value=MagicMock()):
        prov = get_provider()
    assert isinstance(prov, cls)
    assert prov.name == name
