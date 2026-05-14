import logging
import time
from typing import Optional

from google import genai

from app.config import settings
from app.llm.base import LLMResponse

log = logging.getLogger(__name__)


def _model_supports_thinking(model: str) -> bool:
    name = (model or "").lower()
    return "2.5" in name or "thinking" in name


def _resolve_predict_model() -> Optional[str]:
    """Return the per-/predict model override if set, else None.

    Callers that want the override pass `predict=True` to the constructor.
    Empty string in settings means no override — production with both eval
    gates passed has this populated via scripts/deploy.sh.
    """
    override = (settings.GEMINI_MODEL_PREDICT or "").strip()
    return override or None


class GeminiProvider:
    name = "gemini"
    # is_available()'s success-cache TTL. Separate from the context-cache
    # TTL below — same numeric value here by coincidence; do not collapse.
    _AVAILABILITY_CACHE_TTL_S = 30.0
    # How long we hold a prompt-cache handle before tearing it down and
    # creating a fresh one. Gemini's own cache TTL is 1 hour by default;
    # we expire ourselves 10 min earlier so a request never lands on a
    # cache that the API is about to evict.
    _CONTEXT_CACHE_TTL_S = 50 * 60  # 50 min

    def __init__(
        self,
        api_key: Optional[str] = None,
        model: Optional[str] = None,
        *,
        predict: bool = False,
    ):
        self.api_key = api_key if api_key is not None else settings.GEMINI_API_KEY
        # Predict-path callers can ask for the /predict-specific override
        # (settings.GEMINI_MODEL_PREDICT, typically gemini-2.5-flash-lite).
        # Explicit `model=` kwarg still wins — tests pass it directly.
        if model:
            self.model = model
        elif predict and _resolve_predict_model():
            self.model = _resolve_predict_model()
        else:
            self.model = settings.GEMINI_MODEL
        if not self.api_key:
            raise RuntimeError(
                "GEMINI_API_KEY is not set; required for the Gemini provider"
            )
        self._client = genai.Client(api_key=self.api_key)
        self._cache_at: float = 0.0
        self._cache_ok: bool = False
        # Context-cache state. Lazily populated on the first generate()
        # call that supplies a prompt_prefix. (cache_name, created_at,
        # prefix_fingerprint) — the fingerprint is the hash of the
        # prefix string so a deploy that changes the prompt prefix
        # invalidates the cache immediately, no manual flush required.
        self._cached_content_name: Optional[str] = None
        self._cached_at: float = 0.0
        self._cached_prefix_fingerprint: Optional[int] = None

    def is_available(self) -> bool:
        # Cache success only — a transient outage shouldn't lock the provider
        # as down for the next _AVAILABILITY_CACHE_TTL_S. Probe again on every
        # previous failure.
        now = time.monotonic()
        if self._cache_ok and now - self._cache_at < self._AVAILABILITY_CACHE_TTL_S:
            return True
        try:
            it = iter(self._client.models.list())
            next(it, None)
        except Exception:
            return False
        self._cache_ok = True
        self._cache_at = now
        return True

    def _ensure_prompt_cache(self, prompt_prefix: str) -> Optional[str]:
        """Return a Gemini cache name for `prompt_prefix`, creating one if
        needed. Returns None on any failure (prefix too short for the
        provider's threshold, network error, quota) — callers must fall
        back to inline prompts in that case rather than dropping the
        request.

        The cache is keyed by (prefix_fingerprint, model). A prefix
        change in prompts/classify_v5.txt invalidates the in-memory
        handle immediately; the previous Gemini-side cache lingers until
        its own TTL, which is fine — extra storage, no correctness
        issue.
        """
        if not prompt_prefix:
            return None
        fingerprint = hash((self.model, prompt_prefix))
        now = time.monotonic()
        # Hot path: we already have a live cache for this exact prefix
        # and the model hasn't been swapped since it was created.
        if (
            self._cached_content_name is not None
            and self._cached_prefix_fingerprint == fingerprint
            and now - self._cached_at < self._CONTEXT_CACHE_TTL_S
        ):
            return self._cached_content_name
        # Either no cache yet, prefix changed, or we hit our self-imposed
        # TTL. Create a new one. The Gemini SDK requires an explicit
        # `contents=[Content(...)]` payload here, not a bare string —
        # the same shape we'd pass to generate_content if we sent the
        # prefix inline.
        try:
            created = self._client.caches.create(
                model=self.model,
                config={
                    "contents": prompt_prefix,
                    "ttl": "3600s",
                },
            )
        except Exception as e:
            # Common cause: prefix below the model's minimum cacheable
            # size (1,024 tokens for Flash / Flash-Lite). The classifier
            # then proceeds without caching for this request and we
            # don't keep retrying every call — clear the fingerprint so
            # the next generate() goes straight to inline.
            log.warning(
                "gemini_cache_create_failed dep=gemini op=cache.create exc=%s",
                type(e).__name__,
            )
            self._cached_content_name = None
            self._cached_at = 0.0
            self._cached_prefix_fingerprint = None
            return None
        self._cached_content_name = getattr(created, "name", None)
        self._cached_at = now
        self._cached_prefix_fingerprint = fingerprint
        return self._cached_content_name

    def generate(
        self,
        prompt: str,
        *,
        temperature: float = 0.2,
        max_tokens: Optional[int] = None,
        json_mode: bool = True,
        prompt_prefix: Optional[str] = None,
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

        # Context-cache path: caller supplied a static prefix AND the
        # kill switch is on AND we successfully provisioned a cache. If
        # any one of those fails, fall through to the inline path with
        # the full prompt — correctness over optimisation. The caller
        # always hands us just the suffix in `prompt`; whether the
        # prefix needs to be restitched depends only on whether the
        # cache is active.
        contents: str = prompt
        cache_name: Optional[str] = None
        if prompt_prefix:
            if settings.GEMINI_USE_CONTEXT_CACHING:
                cache_name = self._ensure_prompt_cache(prompt_prefix)
            if cache_name is not None:
                # Caching active — only the suffix is sent inline; the
                # prefix lives in the Gemini-side cache referenced by
                # cached_content.
                config["cached_content"] = cache_name
            else:
                # Caching disabled or create failed — stitch the prefix
                # back so the model sees the complete prompt and the
                # caller never has to know about provider-internal
                # cache state.
                contents = prompt_prefix + prompt

        start = time.perf_counter()
        resp = self._client.models.generate_content(
            model=self.model,
            contents=contents,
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
                # `cached_content_token_count` is what the Gemini API
                # reports for tokens served from cache. Present only on
                # cached calls; None otherwise. Surface it so the
                # MLflow logger can track the cache hit rate.
                "cached_input_tokens": getattr(u, "cached_content_token_count", None),
            }
        return LLMResponse(text=text, model=self.model, latency_ms=latency_ms, usage=usage)
