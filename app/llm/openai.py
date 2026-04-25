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
        now = time.monotonic()
        if now - self._cache_at < self._CACHE_TTL_S:
            return self._cache_ok
        try:
            self._client.models.list()
            self._cache_ok = True
        except Exception:
            self._cache_ok = False
        self._cache_at = now
        return self._cache_ok

    def generate(
        self,
        prompt: str,
        *,
        temperature: float = 0.2,
        max_tokens: Optional[int] = None,
        json_mode: bool = True,
    ) -> LLMResponse:
        kwargs: dict = {
            "model": self.model,
            "messages": [{"role": "user", "content": prompt}],
            "temperature": temperature,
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
