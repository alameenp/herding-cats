import time
from typing import Optional

import anthropic

from app.config import settings
from app.llm.base import LLMResponse


class AnthropicProvider:
    name = "anthropic"
    _CACHE_TTL_S = 30.0

    def __init__(self, api_key: Optional[str] = None, model: Optional[str] = None):
        self.api_key = api_key if api_key is not None else settings.ANTHROPIC_API_KEY
        self.model = model or settings.ANTHROPIC_MODEL
        if not self.api_key:
            raise RuntimeError(
                "ANTHROPIC_API_KEY is not set; required for the Anthropic provider"
            )
        self._client = anthropic.Anthropic(api_key=self.api_key)
        self._cache_at: float = 0.0
        self._cache_ok: bool = False

    def is_available(self) -> bool:
        # Cache success only — a transient outage shouldn't lock the provider
        # as down for the next CACHE_TTL_S. Probe again on every previous
        # failure.
        now = time.monotonic()
        if self._cache_ok and now - self._cache_at < self._CACHE_TTL_S:
            return True
        try:
            self._client.models.list(limit=1)
        except Exception:
            return False
        self._cache_ok = True
        self._cache_at = now
        return True

    def generate(
        self,
        prompt: str,
        *,
        temperature: float = 0.2,
        max_tokens: Optional[int] = None,
        json_mode: bool = True,
        prompt_prefix: Optional[str] = None,  # noqa: ARG002 — accepted for protocol compat; Anthropic provider doesn't use prompt caching here
    ) -> LLMResponse:
        start = time.perf_counter()
        msg = self._client.messages.create(
            model=self.model,
            max_tokens=max_tokens if max_tokens is not None else 1024,
            temperature=temperature,
            messages=[{"role": "user", "content": prompt}],
            timeout=settings.LLM_TIMEOUT_S,
        )
        latency_ms = (time.perf_counter() - start) * 1000.0
        text = msg.content[0].text if getattr(msg, "content", None) else ""
        usage = None
        u = getattr(msg, "usage", None)
        if u is not None:
            usage = {
                "input_tokens": getattr(u, "input_tokens", None),
                "output_tokens": getattr(u, "output_tokens", None),
            }
        return LLMResponse(text=text, model=self.model, latency_ms=latency_ms, usage=usage)
