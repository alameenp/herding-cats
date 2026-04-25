from unittest.mock import patch

import pytest

from app.llm.factory import get_provider
from app.llm.ollama import OllamaProvider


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
