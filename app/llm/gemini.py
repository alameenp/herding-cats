import time
from typing import Optional

from google import genai

from app.config import settings
from app.llm.base import LLMResponse


def _model_supports_thinking(model: str) -> bool:
    name = (model or "").lower()
    return "2.5" in name or "thinking" in name


class GeminiProvider:
    name = "gemini"
    _CACHE_TTL_S = 30.0

    def __init__(self, api_key: Optional[str] = None, model: Optional[str] = None):
        self.api_key = api_key if api_key is not None else settings.GEMINI_API_KEY
        self.model = model or settings.GEMINI_MODEL
        if not self.api_key:
            raise RuntimeError(
                "GEMINI_API_KEY is not set; required for the Gemini provider"
            )
        self._client = genai.Client(api_key=self.api_key)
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
            it = iter(self._client.models.list())
            next(it, None)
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
    ) -> LLMResponse:
        # google-genai expresses timeouts in milliseconds via http_options.
        config: dict = {
            "temperature": temperature,
            "http_options": {"timeout": int(settings.LLM_TIMEOUT_S * 1000)},
        }
        if max_tokens is not None:
            config["max_output_tokens"] = max_tokens
        if json_mode:
            config["response_mime_type"] = "application/json"
        # Disable the model's internal reasoning step on thinking-capable
        # Gemini models (2.5 and the explicit "thinking" preview SKUs).
        # Older models (1.x, 2.0) reject the field with a 400, so the
        # substring match is load-bearing — don't widen it without
        # checking each model SKU.
        if settings.GEMINI_DISABLE_THINKING and _model_supports_thinking(self.model):
            config["thinking_config"] = {"thinking_budget": 0}

        start = time.perf_counter()
        resp = self._client.models.generate_content(
            model=self.model,
            contents=prompt,
            config=config,
        )
        latency_ms = (time.perf_counter() - start) * 1000.0

        text = getattr(resp, "text", None) or ""
        usage = None
        u = getattr(resp, "usage_metadata", None)
        if u is not None:
            usage = {
                "input_tokens": getattr(u, "prompt_token_count", None),
                "output_tokens": getattr(u, "candidates_token_count", None),
            }
        return LLMResponse(text=text, model=self.model, latency_ms=latency_ms, usage=usage)
