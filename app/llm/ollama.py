import time
from typing import Optional

import requests

from app.config import settings
from app.llm.base import LLMResponse


class OllamaProvider:
    name = "ollama"

    def __init__(
        self,
        url: Optional[str] = None,
        model: Optional[str] = None,
        timeout: Optional[float] = None,
        health_timeout: Optional[float] = None,
    ):
        self.url = url or settings.OLLAMA_URL
        self.model = model or settings.MODEL_NAME
        self.timeout = timeout if timeout is not None else settings.OLLAMA_TIMEOUT_S
        self.health_timeout = (
            health_timeout if health_timeout is not None else settings.OLLAMA_HEALTH_TIMEOUT_S
        )

    def is_available(self) -> bool:
        try:
            r = requests.get(f"{self.url}/api/tags", timeout=self.health_timeout)
            return r.status_code == 200
        except requests.RequestException:
            return False

    def generate(
        self,
        prompt: str,
        *,
        temperature: float = 0.2,
        max_tokens: Optional[int] = None,
        json_mode: bool = True,
        prompt_prefix: Optional[str] = None,  # noqa: ARG002 — accepted for protocol compat; Ollama has no remote prompt cache
    ) -> LLMResponse:
        options: dict = {"temperature": temperature}
        if max_tokens is not None:
            options["num_predict"] = max_tokens
        payload: dict = {
            "model": self.model,
            "prompt": prompt,
            "stream": False,
            "options": options,
        }
        if json_mode:
            payload["format"] = "json"

        start = time.perf_counter()
        r = requests.post(f"{self.url}/api/generate", json=payload, timeout=self.timeout)
        r.raise_for_status()
        latency_ms = (time.perf_counter() - start) * 1000.0
        return LLMResponse(
            text=r.json()["response"], model=self.model, latency_ms=latency_ms
        )
