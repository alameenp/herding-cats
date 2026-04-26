from typing import Optional

from app.config import settings
from app.llm.base import LLMProvider


def get_provider(name: Optional[str] = None) -> LLMProvider:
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
        return GeminiProvider()
    raise ValueError(f"unknown LLM_PROVIDER: {chosen!r}")
