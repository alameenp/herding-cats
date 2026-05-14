import time
from typing import Optional

import openai

from app.config import settings
from app.llm.base import LLMResponse


class OpenAIProvider:
    name = "openai"
    _CACHE_TTL_S = 30.0

    def __init__(self, api_key: Optional[str] = None, model: Optional[str] = None):
        self.api_key = api_key if api_key is not None else settings.OPENAI_API_KEY
        self.model = model or settings.OPENAI_MODEL
        if not self.api_key:
            raise RuntimeError(
                "OPENAI_API_KEY is not set; required for the OpenAI provider"
            )
        self._client = openai.OpenAI(api_key=self.api_key)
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
            self._client.models.list()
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
        prompt_prefix: Optional[str] = None,  # noqa: ARG002 — accepted for protocol compat; OpenAI caching is implicit and needs no caller hint
    ) -> LLMResponse:
        kwargs: dict = {
            "model": self.model,
            "messages": [{"role": "user", "content": prompt}],
            "temperature": temperature,
            "timeout": settings.LLM_TIMEOUT_S,
        }
        if max_tokens is not None:
            kwargs["max_tokens"] = max_tokens
        if json_mode:
            kwargs["response_format"] = {"type": "json_object"}

        start = time.perf_counter()
        resp = self._client.chat.completions.create(**kwargs)
        latency_ms = (time.perf_counter() - start) * 1000.0
        text = resp.choices[0].message.content or ""
        usage = None
        u = getattr(resp, "usage", None)
        if u is not None:
            usage = {
                "input_tokens": getattr(u, "prompt_tokens", None),
                "output_tokens": getattr(u, "completion_tokens", None),
            }
        return LLMResponse(text=text, model=self.model, latency_ms=latency_ms, usage=usage)
