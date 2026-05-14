from typing import Optional

from app.config import settings
from app.llm.base import LLMProvider


def get_provider(name: Optional[str] = None, *, predict: bool = False) -> LLMProvider:
    """Resolve the provider class for `name` (or settings.LLM_PROVIDER).

    `predict=True` tells the Gemini provider to honor the
    /predict-specific model override (settings.GEMINI_MODEL_PREDICT). The
    other providers ignore the flag — the override is Gemini-only.
    """
    chosen = (name or settings.LLM_PROVIDER).lower()
    if chosen == "ollama":
        from app.llm.ollama import OllamaProvider
        return OllamaProvider()
    if chosen == "anthropic":
        from app.llm.anthropic import AnthropicProvider
        return AnthropicProvider()
    if chosen == "openai":
        from app.llm.openai import OpenAIProvider
        return OpenAIProvider()
    if chosen == "gemini":
        from app.llm.gemini import GeminiProvider
        return GeminiProvider(predict=predict)
    raise ValueError(f"unknown LLM_PROVIDER: {chosen!r}")
